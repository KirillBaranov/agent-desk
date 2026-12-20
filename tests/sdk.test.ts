import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';
import { AgentDeskClient } from '../src/sdk/client.js';
import { AgentDeskHub, createHubHttpServer } from '../src/sdk/core.js';
import { createAgentDeskProxy } from '../src/sdk/proxy.js';
import { loadConfig } from '../src/shared/config.js';

test('SDK AgentDeskClient + binary /frame.jpg + metaOnly SSE + createAgentDeskProxy work end-to-end without MCP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-desk-sdk-'));
  const token = 'sdk-test-token-0123456789abcdef0123';

  // Local test target page
  const targetServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><title>SDK Target</title><body style="padding:24px;font-family:sans-serif"><h1 id="hdr">Hello SDK</h1><button id="btn" onclick="document.getElementById(\'hdr\').textContent=\'Clicked\'">Tap Me</button></body></html>',
    );
  });
  await new Promise<void>((r) => targetServer.listen(0, '127.0.0.1', () => r()));
  const targetUrl = `http://127.0.0.1:${(targetServer.address() as AddressInfo).port}`;

  const cfg = {
    ...loadConfig(),
    dataDir: dir,
    profilesDir: join(dir, 'profiles'),
    downloadsDir: join(dir, 'downloads'),
    policiesPath: join(dir, 'policies.json'),
    credentialsPath: join(dir, 'credentials.json'),
    pidPath: join(dir, 'daemon.pid'),
    tokenPath: join(dir, 'auth-token'),
    port: 0,
  };
  const hub = new AgentDeskHub(cfg, {
    authToken: token,
    version: '0.2.0',
    buildStamp: '0.2.0:sdk-test',
  });
  await hub.init();
  const hubServer = createHubHttpServer(hub, { authToken: token });
  await new Promise<void>((r) => hubServer.listen(0, '127.0.0.1', () => r()));
  const hubUrl = `http://127.0.0.1:${(hubServer.address() as AddressInfo).port}`;

  // Simulated custom harness backend mounting createAgentDeskProxy (zero token exposed to browser)
  const proxyHandler = createAgentDeskProxy({
    baseUrl: hubUrl,
    authToken: token,
    prefix: '/api/agent-desk',
  });
  const studioServer = http.createServer(async (req, res) => {
    if (await proxyHandler(req, res)) return;
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((r) => studioServer.listen(0, '127.0.0.1', () => r()));
  const studioUrl = `http://127.0.0.1:${(studioServer.address() as AddressInfo).port}`;

  const client = new AgentDeskClient({ baseUrl: hubUrl, authToken: token, autoStart: false });

  try {
    const started = await client.startBrowser({ url: targetUrl, label: 'SDK Session' });
    const sid = started.session.id;
    assert.ok(sid.startsWith('br_'));
    assert.equal(started.snapshot.title, 'SDK Target');

    // Binary JPEG frame + ETag 304 Not Modified
    const frame1 = await client.fetchFrameBytes(sid);
    assert.equal(frame1.notModified, false);
    assert.ok(frame1.bytes && frame1.bytes.byteLength > 500);
    assert.equal(frame1.bytes[0], 0xff);
    assert.equal(frame1.bytes[1], 0xd8);
    assert.ok(frame1.etag);

    const frame304 = await client.fetchFrameBytes(sid, frame1.etag);
    assert.equal(frame304.notModified, true);

    // Subscribe to metaOnly SSE and verify zero base64 payload on snapshot notification
    let gotMetaState = false;
    let gotMetaSnapshot = false;
    const unsub = client.subscribe(
      sid,
      (event, data) => {
        if (event === 'state') {
          const st = data as { snapshot?: { dataBase64?: string } | null };
          if (st.snapshot) {
            assert.equal(st.snapshot.dataBase64, '');
            gotMetaState = true;
          }
        }
        if (event === 'snapshot') {
          const ev = data as { frame?: { dataBase64?: string } };
          assert.equal(ev.frame?.dataBase64, '');
          gotMetaSnapshot = true;
        }
      },
      { metaOnly: true },
    );

    const deadline = Date.now() + 3000;
    while (!gotMetaState && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(gotMetaState, true, 'expected metaOnly state event');

    // Click triggers snapshot update
    await client.act({ sessionId: sid, action: 'click', selector: '#btn' });
    const snapDeadline = Date.now() + 3000;
    while (!gotMetaSnapshot && Date.now() < snapDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(gotMetaSnapshot, true, 'expected metaOnly snapshot event');
    unsub();

    // Handoff loop through SDK
    const ho = await client.requestHandoff({
      sessionId: sid,
      kind: 'review',
      title: 'Check button',
      instructions: 'Confirm click',
      wait: false,
    });
    const resolved = await client.resolveHandoff({ handoffId: ho.handoff.id, outcome: 'completed' });
    assert.equal(resolved.handoff.status, 'completed');

    // Proxy forwards /state and binary /frame.jpg WITHOUT client sending any token
    const proxiedState = await fetch(`${studioUrl}/api/agent-desk/state?sessionId=${sid}`);
    assert.equal(proxiedState.status, 200);
    const proxiedJson = (await proxiedState.json()) as { selectedSessionId?: string };
    assert.equal(proxiedJson.selectedSessionId, sid);

    const proxiedFrame = await fetch(`${studioUrl}/api/agent-desk/sessions/${sid}/frame.jpg`);
    assert.equal(proxiedFrame.status, 200);
    const proxiedBuf = new Uint8Array(await proxiedFrame.arrayBuffer());
    assert.equal(proxiedBuf[0], 0xff);
    assert.equal(proxiedBuf[1], 0xd8);

    await client.closeBrowser(sid);
  } finally {
    studioServer.close();
    hubServer.close();
    targetServer.close();
    await hub.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('SDK viewport subpath bundles cleanly for browsers with zero Node.js builtins', async () => {
  const result = await esbuild.build({
    entryPoints: [resolve('src/sdk/viewport.ts')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    write: false,
    metafile: true,
  });
  const inputs = Object.keys(result.metafile.inputs);
  assert.ok(inputs.length > 0);
  const bad = inputs.filter((p) => p.startsWith('node:') || p.includes('/daemon/') || p.includes('/mcp/'));
  assert.deepEqual(bad, []);
});
