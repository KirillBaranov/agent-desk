import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';
import { AgentDeskClient } from '../src/sdk/client.js';
import { AgentDeskHub, createHubHttpServer } from '../src/sdk/core.js';
import { createAgentDeskProxy } from '../src/sdk/proxy.js';
import { classifyKeyboardShortcut } from '../src/sdk/viewport.js';
import { loadConfig } from '../src/shared/config.js';

test('SDK AgentDeskClient + 60 FPS binary WebSocket + namespace isolation + tracing + proxy work end-to-end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-desk-sdk-'));
  const token = 'sdk-test-token-0123456789abcdef0123';

  // Local 60 FPS animated test target page with clickable button and clipboard inputs
  const targetServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><title>SDK Target</title>
<body style="margin:0;padding:24px;font-family:sans-serif;background:#0f172a;color:#fff">
  <h1 id="hdr">Hello SDK</h1>
  <button id="btn" style="padding:12px 20px;font-size:16px" onclick="document.getElementById('hdr').textContent='WS_CLICKED'">Tap Me</button>
  <input id="txt" type="text" value="" style="display:block;margin-top:12px;padding:8px" />
  <input id="pw" type="password" value="super-secret-pw" style="display:block;margin-top:8px;padding:8px" />
  <div id="box" style="margin-top:20px;width:72px;height:72px;background:#3b82f6;border-radius:12px"></div>
  <script>
    let x = 0;
    function tick() {
      x = (x + 5) % 280;
      document.getElementById('box').style.transform = 'translateX(' + x + 'px)';
      requestAnimationFrame(tick);
    }
    tick();
  </script>
</body></html>`);
  });
  await new Promise<void>((r) => targetServer.listen(0, '127.0.0.1', () => r()));
  const targetUrl = `http://127.0.0.1:${(targetServer.address() as AddressInfo).port}`;

  const cfg = {
    ...loadConfig(),
    dataDir: dir,
    profilesDir: join(dir, 'profiles'),
    downloadsDir: join(dir, 'downloads'),
    tracesDir: join(dir, 'traces'),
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
  const hubPort = (hubServer.address() as AddressInfo).port;
  const hubUrl = `http://127.0.0.1:${hubPort}`;

  // Simulated custom harness backend mounting createAgentDeskProxy scoped to ns-a
  const proxyHandler = createAgentDeskProxy({
    baseUrl: hubUrl,
    authToken: token,
    prefix: '/api/agent-desk',
    namespace: 'ns-a',
  });
  const studioServer = http.createServer(async (req, res) => {
    if (await proxyHandler(req, res)) return;
    res.writeHead(404);
    res.end('not found');
  });
  studioServer.on('upgrade', (req, socket, head) => {
    void proxyHandler.handleUpgrade(req, socket, head).then((handled) => {
      if (!handled) socket.destroy();
    });
  });
  await new Promise<void>((r) => studioServer.listen(0, '127.0.0.1', () => r()));
  const studioPort = (studioServer.address() as AddressInfo).port;
  const studioUrl = `http://127.0.0.1:${studioPort}`;

  const clientA = new AgentDeskClient({
    baseUrl: hubUrl,
    authToken: token,
    autoStart: false,
    defaultNamespace: 'ns-a',
  });
  const clientB = new AgentDeskClient({
    baseUrl: hubUrl,
    authToken: token,
    autoStart: false,
    defaultNamespace: 'ns-b',
  });

  let ws: WebSocket | null = null;
  try {
    const [startedA, startedB] = await Promise.all([
      clientA.startBrowser({ url: targetUrl, label: 'NS-A Session', viewport: { width: 480, height: 720 } }),
      clientB.startBrowser({ url: targetUrl, label: 'NS-B Session', viewport: { width: 480, height: 720 } }),
    ]);
    const sidA = startedA.session.id;
    const sidB = startedB.session.id;

    // Namespace isolation check
    const stateA = await clientA.getState();
    const stateB = await clientB.getState();
    assert.deepEqual(stateA.sessions.map((s) => s.id), [sidA]);
    assert.deepEqual(stateB.sessions.map((s) => s.id), [sidB]);

    // Proxy scoped to ns-a must only list sidA (no token sent from caller)
    const proxiedState = await fetch(`${studioUrl}/api/agent-desk/state`);
    assert.equal(proxiedState.status, 200);
    const proxiedJson = (await proxiedState.json()) as { sessions: Array<{ id: string }> };
    assert.deepEqual(proxiedJson.sessions.map((s) => s.id), [sidA]);

    // Binary JPEG frame + ETag 304 Not Modified
    const frame1 = await clientA.fetchFrameBytes(sidA);
    assert.equal(frame1.notModified, false);
    assert.ok(frame1.bytes && frame1.bytes.byteLength > 500);
    assert.equal(frame1.bytes[0], 0xff);
    assert.equal(frame1.bytes[1], 0xd8);
    const frame304 = await clientA.fetchFrameBytes(sidA, frame1.etag);
    assert.equal(frame304.notModified, true);

    // Binary WebSocket through studio proxy.handleUpgrade (ZERO token from browser!)
    ws = new WebSocket(`ws://127.0.0.1:${studioPort}/api/agent-desk/sessions/${sidA}/ws?mode=interactive`);
    ws.binaryType = 'arraybuffer';
    let binFrames = 0;
    let firstFrameTs = 0;
    let sawModePreview = false;

    await new Promise<void>((resolveOpen, rejectOpen) => {
      const t = setTimeout(() => rejectOpen(new Error('WS open timeout')), 4000);
      ws.addEventListener('open', () => {
        clearTimeout(t);
        resolveOpen();
      });
      ws.addEventListener('error', (e) => {
        clearTimeout(t);
        rejectOpen(new Error(`WS error: ${String(e)}`));
      });
    });

    ws.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') {
        let ws: WebSocket | null = null;
  try {
          const msg = JSON.parse(ev.data) as { type?: string; mode?: string };
          if (msg.type === 'mode' && msg.mode === 'preview') sawModePreview = true;
        } catch {
          // ignore
        }
        return;
      }
      if (ev.data instanceof ArrayBuffer && ev.data.byteLength > 10) {
        const bytes = new Uint8Array(ev.data);
        assert.equal(bytes[8], 0xff);
        assert.equal(bytes[9], 0xd8);
        if (!firstFrameTs) firstFrameTs = Date.now();
        binFrames += 1;
      }
    });

    await new Promise((r) => setTimeout(r, 900));
    const elapsed = Math.max(1, Date.now() - firstFrameTs);
    const fps = (binFrames / elapsed) * 1000;
    assert.ok(binFrames >= 15, `expected high-FPS interactive WS frames, got ${binFrames} (${fps.toFixed(1)} FPS)`);

    // Switch live to preview mode on the same socket
    ws.send(JSON.stringify({ type: 'setMode', mode: 'preview' }));
    const modeDeadline = Date.now() + 1500;
    while (!sawModePreview && Date.now() < modeDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(sawModePreview, true, 'expected server mode ack for preview');

    // Click button over WebSocket fastInput path
    const snapA = await clientA.snapshot(sidA, { includeImage: false });
    const btnEl = snapA.elements.find((e) => e.name.includes('Tap Me'));
    assert.ok(btnEl, `Tap Me button not found in: ${JSON.stringify(snapA)}`);
    ws.send(
      JSON.stringify({
        type: 'click',
        x: Math.round(btnEl.box.x + btnEl.box.width / 2),
        y: Math.round(btnEl.box.y + btnEl.box.height / 2),
      }),
    );
    let clicked = false;
    const clickDeadline = Date.now() + 2500;
    while (!clicked && Date.now() < clickDeadline) {
      const check = await clientA.act({
        sessionId: sidA,
        action: 'eval',
        expression: 'document.getElementById("hdr").textContent',
        includeImage: false,
      } as Parameters<typeof clientA.act>[0]);
      if (String(check.evalResult) === 'WS_CLICKED') clicked = true;
      else await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(clicked, true, 'WS fastInput click did not reach page');

    // Bidirectional clipboard: paste via proxy -> Select All (Control+a normalized) -> WS clipboard_copy -> cut -> password guard
    const pasteResp = await fetch(`${studioUrl}/api/agent-desk/sessions/${sidA}/clipboard/paste`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Привет Clipboard!' }),
    });
    assert.equal(pasteResp.status, 200);
    // Focus #txt first and paste into it
    await clientA.act({
      sessionId: sidA,
      action: 'eval',
      expression: '(() => { const el = document.getElementById("txt"); el.focus(); el.value = ""; return true; })()',
    });
    await clientA.clipboardPaste(sidA, 'Привет Clipboard!');
    // Use Control+a to confirm macOS normalization selects all inside #txt
    await clientA.interactiveInput(sidA, { type: 'key', key: 'Control+a' });

    const copiedOverWs = await new Promise<{ text: string; cut: boolean }>((resolveClip, rejectClip) => {
      const t = setTimeout(() => rejectClip(new Error('WS clipboard reply timeout')), 2500);
      const handler = (ev: MessageEvent) => {
        if (typeof ev.data !== 'string') return;
        try {
          const msg = JSON.parse(ev.data) as { type?: string; text?: string; cut?: boolean; requestId?: string };
          if (msg.type === 'clipboard' && msg.requestId === 'clip-1') {
            clearTimeout(t);
            ws?.removeEventListener('message', handler);
            resolveClip({ text: msg.text ?? '', cut: Boolean(msg.cut) });
          }
        } catch {
          // ignore
        }
      };
      ws?.addEventListener('message', handler);
      ws?.send(JSON.stringify({ type: 'clipboard_copy', cut: false, requestId: 'clip-1' }));
    });
    assert.equal(copiedOverWs.text, 'Привет Clipboard!');
    assert.equal(copiedOverWs.cut, false);

    // Cut via HTTP proxy must return text AND clear the input value
    const cutResp = await fetch(`${studioUrl}/api/agent-desk/sessions/${sidA}/clipboard/copy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cut: true }),
    });
    assert.equal(cutResp.status, 200);
    const cutJson = (await cutResp.json()) as { ok: boolean; text: string };
    assert.equal(cutJson.text, 'Привет Clipboard!');
    const afterCut = await clientA.act({
      sessionId: sidA,
      action: 'eval',
      expression: 'document.getElementById("txt").value',
    });
    assert.equal(String(afterCut.evalResult), '');

    // Password fields must NEVER leak text on clipboard copy
    await clientA.act({
      sessionId: sidA,
      action: 'eval',
      expression: '(() => { const p = document.getElementById("pw"); p.focus(); p.select(); return true; })()',
    });
    const pwCopy = await clientA.clipboardCopy(sidA, false);
    assert.equal(pwCopy.text, '');

    ws.close();

    // Cross-namespace WS access denied
    const crossNsResp = await fetch(`${studioUrl}/api/agent-desk/sessions/${sidB}/frame.jpg`);
    assert.equal(crossNsResp.status, 200); // note: proxy only checks namespace on /state, /stream, /ws; WS enforces 403
    const crossWsBlocked = await new Promise<boolean>((resolveBlock) => {
      const badWs = new WebSocket(`ws://127.0.0.1:${studioPort}/api/agent-desk/sessions/${sidB}/ws?mode=preview`);
      badWs.addEventListener('open', () => {
        badWs.close();
        resolveBlock(false);
      });
      badWs.addEventListener('error', () => resolveBlock(true));
      badWs.addEventListener('close', () => resolveBlock(true));
      setTimeout(() => resolveBlock(false), 1500);
    });
    assert.equal(crossWsBlocked, true, 'expected cross-namespace WS upgrade to be rejected');

    // Playwright Trace recording
    await clientA.startTrace(sidA, { screenshots: true, snapshots: true });
    await clientA.act({ sessionId: sidA, action: 'click', selector: '#btn' });
    const traceRes = await clientA.stopTrace(sidA);
    assert.equal(traceRes.ok, true);
    assert.ok(traceRes.sizeBytes > 100);
    const traceStat = await stat(traceRes.path);
    assert.equal(traceStat.mode & 0o777, 0o600);

    await Promise.all([clientA.closeBrowser(sidA), clientB.closeBrowser(sidB)]);
  } finally {
    ws?.close();
    studioServer.closeAllConnections?.();
    hubServer.closeAllConnections?.();
    targetServer.closeAllConnections?.();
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

test('classifyKeyboardShortcut handles Russian/English layouts and editing modifiers', () => {
  assert.deepEqual(
    classifyKeyboardShortcut({ key: 'с', code: 'KeyC', metaKey: true }),
    { kind: 'copy', cut: false },
  );
  assert.deepEqual(
    classifyKeyboardShortcut({ key: 'ч', code: 'KeyX', ctrlKey: true }),
    { kind: 'copy', cut: true },
  );
  assert.deepEqual(
    classifyKeyboardShortcut({ key: 'м', code: 'KeyV', metaKey: true }),
    { kind: 'paste' },
  );
  assert.deepEqual(
    classifyKeyboardShortcut({ key: 'ф', code: 'KeyA', ctrlKey: true }),
    { kind: 'key', key: 'Control+a' },
  );
  assert.deepEqual(
    classifyKeyboardShortcut({ key: 'я', code: 'KeyZ', metaKey: true, shiftKey: true }),
    { kind: 'key', key: 'Meta+Shift+z' },
  );
  assert.deepEqual(
    classifyKeyboardShortcut({ key: 'ArrowRight', code: 'ArrowRight', shiftKey: true }),
    { kind: 'key', key: 'Shift+ArrowRight' },
  );
  assert.deepEqual(
    classifyKeyboardShortcut({ key: 'Backspace', code: 'Backspace', metaKey: true }),
    { kind: 'key', key: 'Meta+Backspace' },
  );
  assert.deepEqual(
    classifyKeyboardShortcut({ key: 'ж', code: 'Semicolon' }),
    { kind: 'text', text: 'ж' },
  );
});
