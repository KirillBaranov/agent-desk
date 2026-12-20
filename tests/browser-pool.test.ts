import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BrowserPool } from '../src/daemon/browser-pool.js';
import { KeychainVault } from '../src/daemon/keychain-vault.js';
import { PolicyStore } from '../src/daemon/policy-store.js';
import { SessionManager } from '../src/daemon/session-manager.js';

function startTestWebServer(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    const url = req.url || '/';
    if (req.method === 'POST' && url === '/login') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const params = new URLSearchParams(body);
        if (params.get('username') === 'admin' && params.get('password') === 'devpass42') {
          res.writeHead(302, {
            Location: '/dashboard',
            'Set-Cookie': 'session=ok-admin; Path=/; HttpOnly',
          });
          res.end();
        } else {
          res.writeHead(401, { 'Content-Type': 'text/html' });
          res.end('<h1>Invalid credentials</h1>');
        }
      });
      return;
    }

    if (url === '/dashboard') {
      const cookie = req.headers.cookie || '';
      if (!cookie.includes('session=ok-admin')) {
        res.writeHead(302, { Location: '/login' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html><title>Dashboard</title><body><h1>Welcome Admin</h1><a href="/login">Sign out</a></body></html>');
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><html><title>Login</title><body>
      <h1>Test Login</h1>
      <form method="POST" action="/login">
        <label for="u">Username</label>
        <input id="u" name="username" type="text" />
        <label for="p">Password</label>
        <input id="p" name="password" type="password" />
        <button type="submit">Sign in</button>
      </form>
    </body></html>`);
  });

  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolveListen({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('BrowserPool supports parallel isolated sessions, Keychain dev auth, profile cloning, and JPEG snapshots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-desk-browser-'));
  const { server, baseUrl } = await startTestWebServer();

  // In-memory mock security runner so this test is hermetic and fast.
  const store = new Map<string, string>();
  const vault = new KeychainVault({
    credentialsPath: join(dir, 'credentials.json'),
    serviceName: 'test-svc',
    securityRunner: async (args) => {
      const cmd = args[0];
      const acctIdx = args.indexOf('-a');
      const id = acctIdx >= 0 ? args[acctIdx + 1] : '';
      if (cmd === 'add-generic-password') {
        const wIdx = args.indexOf('-w');
        store.set(id, args[wIdx + 1]);
        return { stdout: '', stderr: '' };
      }
      if (cmd === 'find-generic-password') {
        return { stdout: `${store.get(id) ?? ''}\n`, stderr: '' };
      }
      if (cmd === 'delete-generic-password') {
        store.delete(id);
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  });

  const sessions = new SessionManager();
  const policies = new PolicyStore({ policiesPath: join(dir, 'policies.json') });
  await policies.load();
  await vault.load();

  const pool = new BrowserPool({
    profilesDir: join(dir, 'profiles'),
    sessions,
    policies,
    vault,
  });

  try {
    const cred = await vault.save({
      origin: baseUrl,
      label: 'Local Dev Admin',
      username: 'admin',
      password: 'devpass42',
      autoApprove: true,
    });

    // Launch TWO isolated sessions in parallel
    const [s1, s2] = await Promise.all([
      pool.startSession({ url: `${baseUrl}/login`, label: 'Agent A', profile: 'ephemeral' }),
      pool.startSession({ url: `${baseUrl}/login`, label: 'Agent B', profile: 'ephemeral' }),
    ]);

    assert.notEqual(s1.session.id, s2.session.id);
    assert.ok(s1.snapshot.snapshot?.dataBase64.length);
    assert.equal(s1.snapshot.snapshot?.mimeType, 'image/jpeg');

    // Sign in only on Session 1 using Keychain vault
    const loginRes = await pool.authLogin(s1.session.id, cred.id);
    assert.equal(loginRes.ok, true);
    assert.ok(loginRes.urlAfter.endsWith('/dashboard'));
    assert.equal(JSON.stringify(loginRes).includes('devpass42'), false);

    // Session 2 MUST remain isolated on /login
    const s2Snap = await pool.navigate(s2.session.id, `${baseUrl}/dashboard`);
    assert.ok(s2Snap.url.endsWith('/login'));

    // Save authenticated profile from Session 1 and clone into Session 3
    await pool.saveProfile(s1.session.id, 'dev');
    const s3 = await pool.startSession({
      url: `${baseUrl}/dashboard`,
      label: 'Agent C',
      profile: 'dev',
    });
    assert.ok(s3.snapshot.url.endsWith('/dashboard'));

    // Failed initial goto must clean up the context and not leave a ghost active session
    const activeBefore = sessions.list(false).length;
    await assert.rejects(
      () =>
        pool.startSession({
          url: 'http://127.0.0.1:1',
          label: 'Broken Target',
          profile: 'ephemeral',
        }),
    );
    assert.equal(sessions.list(false).length, activeBefore);
    const closedBroken = sessions
      .list(true)
      .find((s) => s.label === 'Broken Target');
    assert.equal(closedBroken?.status, 'closed');
    assert.ok(closedBroken?.lastError);

    // Idle TTL sweep closes stale running browser sessions but spares paused sessions
    const { AgentDeskHub } = await import('../src/daemon/hub.js');
    const hub = new AgentDeskHub({
      dataDir: dir,
      profilesDir: join(dir, 'profiles'),
      policiesPath: join(dir, 'policies.json'),
      credentialsPath: join(dir, 'credentials.json'),
      pidPath: join(dir, 'daemon.pid'),
      host: '127.0.0.1',
      port: 0,
      cuaDriverBin: '/nonexistent/cua-driver',
      keychainService: 'test-svc',
      sessionIdleTtlMs: 1000,
      browserProxyBypass: 'localhost,127.0.0.1',
    });
    try {
      const idle = await hub.browser.startSession({ label: 'Idle-Run' });
      const paused = await hub.browser.startSession({ label: 'Idle-Paused' });
      hub.sessions.setStatus(paused.session.id, 'paused');
      const swept = await hub.sweepIdleSessions(Date.now() + 5000);
      assert.equal(swept, 1);
      assert.equal(hub.sessions.get(idle.session.id)?.status, 'closed');
      assert.equal(hub.sessions.get(paused.session.id)?.status, 'paused');
    } finally {
      await hub.shutdown();
    }
  } finally {
    await pool.shutdown();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
