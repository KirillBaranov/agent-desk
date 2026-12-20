import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../src/shared/config.js';
import { AgentDeskHub } from '../src/daemon/hub.js';
import { createHubHttpServer } from '../src/daemon/server.js';

process.env.AGENT_DESK_UI_HTML = resolve('dist/observer.html');
process.env.AGENT_DESK_CARD_HTML = resolve('dist/card.html');

function rawHttpGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'GET', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('HTTP server enforces per-boot token auth, loopback Host, CORS Origin allowlist, and cross-site cookie guard', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-desk-sec-'));
  const token = 'test-secret-token-0123456789abcdef';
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
    allowedOrigins: ['https://studio.example.local'],
  };
  const hub = new AgentDeskHub(cfg, { authToken: token, version: '0.2.0', buildStamp: '0.2.0:test' });
  await hub.init();
  const server = createHubHttpServer(hub, { authToken: token });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const { port } = server.address() as AddressInfo;

  try {
    // 1. /health is loopback-public and does not leak authToken
    const health = await rawHttpGet(port, '/health');
    assert.equal(health.status, 200);
    assert.ok(!health.body.includes(token), 'health must not leak auth token');
    assert.equal(health.headers['access-control-allow-origin'], undefined);

    // 2. Non-loopback Host header blocked (DNS rebinding guard)
    const badHost = await rawHttpGet(port, '/health', { Host: 'evil.attacker.com:47821' });
    assert.equal(badHost.status, 403);

    // 3. Disallowed Origin blocked (no wildcard CORS)
    const badOrigin = await rawHttpGet(port, '/api/state', {
      Origin: 'https://evil.example.com',
      Authorization: `Bearer ${token}`,
    });
    assert.equal(badOrigin.status, 403);

    // 4. Allowed custom Origin echoed cleanly
    const goodOrigin = await rawHttpGet(port, '/api/state', {
      Origin: 'https://studio.example.local',
      Authorization: `Bearer ${token}`,
    });
    assert.equal(goodOrigin.status, 200);
    assert.equal(goodOrigin.headers['access-control-allow-origin'], 'https://studio.example.local');

    // 5. Missing token returns 401 on /api/state and HTML routes
    const unauthApi = await rawHttpGet(port, '/api/state');
    assert.equal(unauthApi.status, 401);
    const unauthHtml = await rawHttpGet(port, '/ui');
    assert.equal(unauthHtml.status, 401);

    // 6. Cross-site cookie-only API call rejected
    const crossSite = await rawHttpGet(port, '/api/state', {
      Cookie: `agent_desk_token=${token}`,
      'Sec-Fetch-Site': 'cross-site',
    });
    assert.equal(crossSite.status, 403);

    // 7. HTML route with ?token= sets HttpOnly SameSite=Lax cookie + meta tag + frame-ancestors
    const uiRes = await rawHttpGet(port, `/ui?token=${token}`);
    assert.equal(uiRes.status, 200);
    const setCookie = String(uiRes.headers['set-cookie'] || '');
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Lax'));
    assert.ok(uiRes.body.includes(`<meta name="agent-desk-token" content="${token}" />`));
    const csp = String(uiRes.headers['content-security-policy'] || '');
    assert.ok(csp.includes('frame-ancestors'));
    assert.ok(csp.includes('https://studio.example.local'));
    assert.equal(uiRes.headers['x-frame-options'], undefined);
  } finally {
    server.close();
    await hub.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
