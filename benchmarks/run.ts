import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  BENCH_PASSWORD,
  BENCH_USERNAME,
  startFixtureServer,
} from './fixture-server.js';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

interface BenchResult {
  id: string;
  name: string;
  status: 'PASS' | 'FAIL' | 'SKIP';
  durationMs: number;
  metrics: Record<string, string | number | boolean | null>;
  error?: string;
}

interface RawToolRes {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function getFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => rej(new Error('Could not determine free port')));
        return;
      }
      const { port } = addr;
      srv.close(() => res(port));
    });
    srv.on('error', rej);
  });
}

async function getFrontmostApp(): Promise<string | null> {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await execFileAsync('osascript', [
      '-e',
      'tell application "System Events" to get name of first application process whose frontmost is true',
    ]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function getText(res: RawToolRes): string {
  return (res.content ?? [])
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text!)
    .join('\n');
}

function getImageSizeBytes(res: RawToolRes): number {
  const img = (res.content ?? []).find((c) => c.type === 'image' && typeof c.data === 'string');
  if (!img?.data) return 0;
  return Buffer.from(img.data, 'base64').byteLength;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, idx)]);
}

function parseSessionId(res: RawToolRes): string {
  const fromSc = res.structuredContent?.sessionId;
  if (typeof fromSc === 'string' && fromSc) return fromSc;
  const match = getText(res).match(/Session:\s*(\S+)/);
  if (!match) throw new Error(`Could not extract sessionId from:\n${getText(res)}`);
  return match[1];
}

function assertOk(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function waitForPendingApproval(
  baseUrl: string,
  authToken: string,
  kind: 'browser_auth' | 'desktop_app',
  targetSubstring: string,
  timeoutMs = 5000,
): Promise<{ id: string; kind: string; target: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const resp = await fetch(`${baseUrl}/api/state`, {
      headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
    });
    const state = (await resp.json()) as {
      approvals?: Array<{ id: string; kind: string; target: string; status: string }>;
    };
    const match = (state.approvals ?? []).find(
      (a) =>
        a.status === 'pending' &&
        a.kind === kind &&
        a.target.toLowerCase().includes(targetSubstring.toLowerCase()),
    );
    if (match) return match;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for pending ${kind} approval for "${targetSubstring}"`);
}

async function runBench(
  id: string,
  name: string,
  fn: () => Promise<Record<string, string | number | boolean | null>>,
): Promise<BenchResult> {
  const t0 = Date.now();
  try {
    const metrics = await fn();
    return { id, name, status: 'PASS', durationMs: Date.now() - t0, metrics };
  } catch (err) {
    return {
      id,
      name,
      status: 'FAIL',
      durationMs: Date.now() - t0,
      metrics: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function main(): Promise<void> {
  const runStart = Date.now();
  const dataDir = await mkdtemp(join(tmpdir(), 'agent-desk-bench-'));
  const benchPort = await getFreePort();
  const benchBaseUrl = `http://127.0.0.1:${benchPort}`;
  const keychainService = `agent-desk-bench-${Date.now()}`;
  const fixture = await startFixtureServer();
  const createdCredIds: string[] = [];

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(rootDir, 'dist/mcp/index.js')],
    env: {
      ...process.env,
      AGENT_DESK_DATA_DIR: dataDir,
      AGENT_DESK_PORT: String(benchPort),
      AGENT_DESK_HOST: '127.0.0.1',
      AGENT_DESK_KEYCHAIN_SERVICE: keychainService,
    },
    stderr: 'pipe',
  });

  const client = new Client(
    { name: 'agent-desk-bench', version: '0.1.0' },
    { capabilities: {} },
  );

  const callTool = async (name: string, args: Record<string, unknown> = {}): Promise<RawToolRes> => {
    return (await client.callTool({ name, arguments: args })) as RawToolRes;
  };

  const results: BenchResult[] = [];
  let luluWindow: { pid: number; windowId: number; app: string } | null = null;

  try {
    await client.connect(transport);
    // Ensure isolated daemon is up
    await callTool('desk_session_status', { probeDesktop: false });
    const benchToken = (await readFile(join(dataDir, 'auth-token'), 'utf8')).trim();
    const apiFetch = (input: string, init: RequestInit = {}): Promise<Response> => {
      const headers = new Headers(init.headers);
      if (benchToken && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${benchToken}`);
      }
      return fetch(input, { ...init, headers });
    };

    // B1: Parallel Browser Isolation & Zero Focus Steal
    results.push(
      await runBench('B1', 'Parallel Browser Isolation & Zero Focus Steal', async () => {
        const beforeApp = await getFrontmostApp();
        const agents = ['alpha', 'beta', 'gamma'];
        const started = await Promise.all(
          agents.map((a) =>
            callTool('browser_session_start', {
              url: `${fixture.baseUrl}/counter?agent=${a}`,
              profile: 'ephemeral',
              label: `Bench-${a}`,
            }),
          ),
        );

        const sessionIds = started.map(parseSessionId);
        const snapBytes = started.map(getImageSizeBytes);
        const actLatencies: number[] = [];

        // Perform different numbers of clicks per session concurrently
        await Promise.all(
          sessionIds.map(async (sid, idx) => {
            const clicks = idx + 1; // alpha=1, beta=2, gamma=3
            for (let c = 0; c < clicks; c += 1) {
              const t0 = Date.now();
              const res = await callTool('browser_act', {
                sessionId: sid,
                action: 'click',
                ref: 'b1',
              });
              actLatencies.push(Date.now() - t0);
              assertOk(!res.isError, `browser_act failed on ${sid}: ${getText(res)}`);
            }
          }),
        );

        const snaps = await Promise.all(
          sessionIds.map((sid) => callTool('browser_snapshot', { sessionId: sid, includeImage: false })),
        );

        for (let i = 0; i < agents.length; i += 1) {
          const text = getText(snaps[i]);
          const expected = `Count ${i + 1} (${agents[i]})`;
          assertOk(text.includes(expected), `Isolation mismatch for ${agents[i]}: expected "${expected}" in:\n${text}`);
        }

        const afterApp = await getFrontmostApp();
        assertOk(beforeApp === afterApp, `Focus stolen: "${beforeApp}" -> "${afterApp}"`);

        const maxSnapKiB = Math.round((Math.max(...snapBytes) / 1024) * 10) / 10;
        assertOk(maxSnapKiB > 0 && maxSnapKiB < 150, `Snapshot size out of range: ${maxSnapKiB} KiB`);

        await Promise.all(sessionIds.map((sid) => callTool('browser_session_close', { sessionId: sid })));

        return {
          sessions: 3,
          focusStolen: beforeApp !== afterApp,
          actP95Ms: percentile(actLatencies, 95),
          maxSnapKiB,
        };
      }),
    );

    // B2: Dev Keychain Auth vs Clean Auth-Form Testing
    results.push(
      await runBench('B2', 'Dev Keychain Auth & Copy-on-Write Profile', async () => {
        // Save auto-approved dev credential directly through daemon HTTP API (mimicking UI + Dev Login)
        const saveResp = await apiFetch(`${benchBaseUrl}/api/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            origin: fixture.baseUrl,
            label: 'Bench Auto Admin',
            username: BENCH_USERNAME,
            password: BENCH_PASSWORD,
            autoApprove: true,
          }),
        });
        assertOk(saveResp.ok, `Failed saving credential: HTTP ${saveResp.status}`);
        const savedJson = (await saveResp.json()) as { credential: { id: string } };
        const credId = savedJson.credential.id;
        createdCredIds.push(credId);

        // Verify metadata on disk has NO plaintext password
        const rawCreds = await readFile(join(dataDir, 'credentials.json'), 'utf8');
        assertOk(!rawCreds.includes(BENCH_PASSWORD), 'Password leaked into credentials.json!');

        // Clean ephemeral session MUST land on /login and allow testing bad credentials
        const cleanStart = await callTool('browser_session_start', {
          url: `${fixture.baseUrl}/login`,
          profile: 'ephemeral',
          label: 'Bench-AuthTest',
        });
        const cleanId = parseSessionId(cleanStart);
        assertOk(getText(cleanStart).includes('/login'), 'Ephemeral session did not stay on /login');

        await callTool('browser_act', { sessionId: cleanId, action: 'fill', selector: '#u', value: 'wrong' });
        await callTool('browser_act', { sessionId: cleanId, action: 'fill', selector: '#p', value: 'badpass' });
        const badRes = await callTool('browser_act', { sessionId: cleanId, action: 'click', selector: 'button[type="submit"]' });
        assertOk(getText(badRes).includes('Login Failed'), 'Failed login test did not reach Login Failed page');

        // browser_auth_list must return metadata only
        const listRes = await callTool('browser_auth_list', { origin: fixture.baseUrl });
        const listStr = JSON.stringify(listRes);
        assertOk(!listStr.includes(BENCH_PASSWORD), 'Password leaked in browser_auth_list!');
        assertOk(listStr.includes(credId), 'Saved credential not found in browser_auth_list');

        // Now use Keychain pull-based login on clean session
        await callTool('browser_navigate', { sessionId: cleanId, url: `${fixture.baseUrl}/login` });
        const loginRes = await callTool('browser_auth_login', { sessionId: cleanId, credentialId: credId });
        assertOk(!loginRes.isError, `browser_auth_login failed: ${getText(loginRes)}`);
        assertOk(!JSON.stringify(loginRes).includes(BENCH_PASSWORD), 'Password leaked in browser_auth_login!');
        assertOk(getText(loginRes).includes('/dashboard'), `Expected /dashboard after login, got: ${getText(loginRes)}`);

        // Close and save reusable dev profile
        const closeRes = await callTool('browser_session_close', { sessionId: cleanId, saveProfile: 'bench-dev' });
        assertOk(!closeRes.isError && getText(closeRes).includes('bench-dev'), 'saveProfile failed on close');

        // Two parallel sessions using bench-dev must land authenticated on /dashboard
        const [c1, c2] = await Promise.all([
          callTool('browser_session_start', {
            url: `${fixture.baseUrl}/dashboard`,
            profile: 'bench-dev',
            label: 'Bench-Clone1',
          }),
          callTool('browser_session_start', {
            url: `${fixture.baseUrl}/dashboard`,
            profile: 'bench-dev',
            label: 'Bench-Clone2',
          }),
        ]);
        const c1Id = parseSessionId(c1);
        const c2Id = parseSessionId(c2);
        assertOk(getText(c1).includes('/dashboard'), 'Clone 1 was not authenticated');
        assertOk(getText(c2).includes('/dashboard'), 'Clone 2 was not authenticated');
        await Promise.all([
          callTool('browser_session_close', { sessionId: c1Id }),
          callTool('browser_session_close', { sessionId: c2Id }),
        ]);

        return {
          passwordLeaked: false,
          parallelProfileClones: 2,
          ephemeralAuthTestOk: true,
        };
      }),
    );

    // B3: Approval Gate & Remember-Choice Policy
    results.push(
      await runBench('B3', 'Approval Gate & Remember-Choice Policy', async () => {
        // (a) Browser auth with autoApprove: false -> wait -> approve_remember -> 2nd login needs 0 prompts
        const saveResp = await apiFetch(`${benchBaseUrl}/api/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            origin: fixture.baseUrl,
            label: 'Bench Ask Admin',
            username: BENCH_USERNAME,
            password: BENCH_PASSWORD,
            autoApprove: false,
          }),
        });
        const savedJson = (await saveResp.json()) as { credential: { id: string } };
        const credId = savedJson.credential.id;
        createdCredIds.push(credId);

        const sStart = await callTool('browser_session_start', {
          url: `${fixture.baseUrl}/login`,
          profile: 'ephemeral',
          label: 'Bench-Approval',
        });
        const sid = parseSessionId(sStart);

        const loginPromise = callTool('browser_auth_login', { sessionId: sid, credentialId: credId });
        const pendingAuth = await waitForPendingApproval(benchBaseUrl, benchToken, 'browser_auth', fixture.baseUrl);
        await apiFetch(`${benchBaseUrl}/api/approvals/${pendingAuth.id}/resolve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'approved_remember' }),
        });
        const firstLogin = await loginPromise;
        assertOk(!firstLogin.isError && getText(firstLogin).includes('/dashboard'), 'First approved login failed');

        // Second login should succeed immediately with zero pending approvals
        await callTool('browser_navigate', { sessionId: sid, url: `${fixture.baseUrl}/login` });
        const secondLogin = await callTool('browser_auth_login', { sessionId: sid, credentialId: credId });
        assertOk(!secondLogin.isError && getText(secondLogin).includes('/dashboard'), 'Remembered second login failed');
        await callTool('browser_session_close', { sessionId: sid });

        // (b) Desktop deniedApps guard blocks 1Password immediately
        const deniedRes = await callTool('desktop_act', {
          app: '1Password',
          action: 'click',
          x: 10,
          y: 10,
        });
        assertOk(
          Boolean(deniedRes.isError) && getText(deniedRes).toLowerCase().includes('blocked'),
          `Expected 1Password to be blocked by deniedApps, got: ${getText(deniedRes)}`,
        );

        // (c) Desktop untrusted app raises pending approval, denied aborts cleanly with 0 OS clicks
        const dtPromise = callTool('desktop_act', {
          app: 'LuLu',
          action: 'press_key',
          key: 'escape',
        });
        const pendingDt = await waitForPendingApproval(benchBaseUrl, benchToken, 'desktop_app', 'LuLu');
        await apiFetch(`${benchBaseUrl}/api/approvals/${pendingDt.id}/resolve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'denied' }),
        });
        const dtRes = await dtPromise;
        assertOk(
          Boolean(dtRes.isError) && getText(dtRes).toLowerCase().includes('denied'),
          `Expected denied desktop_act error, got: ${getText(dtRes)}`,
        );

        return {
          browserRememberOk: true,
          deniedAppBlocked: true,
          desktopDenyAborted: true,
        };
      }),
    );

    // B4: Observer Controls (Pause / Resume / Kill)
    results.push(
      await runBench('B4', 'Observer Controls (Pause / Resume / Kill)', async () => {
        const start = await callTool('browser_session_start', {
          url: `${fixture.baseUrl}/counter?agent=ctrl`,
          profile: 'ephemeral',
          label: 'Bench-Ctrl',
        });
        const sid = parseSessionId(start);

        await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/control`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'pause' }),
        });

        const pausedAct = await callTool('browser_act', { sessionId: sid, action: 'click', ref: 'b1' });
        assertOk(
          Boolean(pausedAct.isError) && getText(pausedAct).toLowerCase().includes('paused'),
          `Expected paused rejection, got: ${getText(pausedAct)}`,
        );

        await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/control`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'resume' }),
        });

        const resumedAct = await callTool('browser_act', { sessionId: sid, action: 'click', ref: 'b1' });
        assertOk(!resumedAct.isError && getText(resumedAct).includes('Count 1 (ctrl)'), 'Resume did not unblock action');

        await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/control`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'kill' }),
        });

        const stateResp = await apiFetch(`${benchBaseUrl}/api/state`);
        const state = (await stateResp.json()) as { sessions: Array<{ id: string }> };
        assertOk(!state.sessions.some((s) => s.id === sid), 'Killed session still present in active list');

        return { pauseBlocked: true, resumeUnblocked: true, killRemoved: true };
      }),
    );

    // B5: Background macOS Desktop Inspection (cua-driver, Zero Focus Steal)
    results.push(
      await runBench('B5', 'Background Desktop Inspection (Zero Focus Steal)', async () => {
        const beforeApp = await getFrontmostApp();
        const listRes = await callTool('desktop_list_windows', {});
        assertOk(!listRes.isError, `desktop_list_windows failed: ${getText(listRes)}`);
        const text = getText(listRes);
        const lines = text.split('\n').filter((l) => l.startsWith('- '));

        const parsed = lines
          .map((line) => {
            const m = line.match(/^- (.+?) \(pid (\d+)\) (?:"(.*?)"|\(no title\)) \[window_id: (\d+)\]/);
            if (!m) return null;
            return { app: m[1], pid: Number(m[2]), title: m[3] || '', windowId: Number(m[4]) };
          })
          .filter((w): w is { app: string; pid: number; title: string; windowId: number } => Boolean(w));

        assertOk(parsed.length > 0, `No parsable windows found in:\n${text}`);

        const skip = ['1password', 'keychain', 'passwords', 'bitwarden', 'keepass', 'telegram', 'messages'];
        const preferred =
          parsed.find((w) => w.app.toLowerCase() === 'lulu' && w.title.toLowerCase().includes('rules')) ||
          parsed.find((w) => w.app.toLowerCase() === 'lulu') ||
          parsed.find((w) => w.title && !skip.some((s) => w.app.toLowerCase().includes(s)));

        assertOk(preferred, 'No safe non-sensitive window available for background inspection');
        if (preferred.app.toLowerCase() === 'lulu' && preferred.title.toLowerCase().includes('rules')) {
          luluWindow = { pid: preferred.pid, windowId: preferred.windowId, app: preferred.app };
        }

        const t0 = Date.now();
        const inspectRes = await callTool('desktop_inspect', {
          pid: preferred.pid,
          windowId: preferred.windowId,
          app: preferred.app,
        });
        const inspectMs = Date.now() - t0;
        assertOk(!inspectRes.isError, `desktop_inspect failed: ${getText(inspectRes)}`);

        const imgBytes = getImageSizeBytes(inspectRes);
        const imgKiB = Math.round((imgBytes / 1024) * 10) / 10;
        const elemMatch = getText(inspectRes).match(/elements=(\d+)/);
        const elements = elemMatch ? Number(elemMatch[1]) : 0;
        const afterApp = await getFrontmostApp();

        assertOk(
          afterApp !== preferred.app || beforeApp === preferred.app,
          `Inspected background app "${preferred.app}" stole focus from "${beforeApp}"`,
        );
        assertOk(imgKiB > 0 && imgKiB < 350, `Desktop snapshot size out of range: ${imgKiB} KiB`);

        return {
          targetApp: preferred.app,
          windowId: preferred.windowId,
          inspectMs,
          axElements: elements,
          snapKiB: imgKiB,
          focusStolen: beforeApp !== afterApp && afterApp === preferred.app,
        };
      }),
    );

    // B5b: Narrowed Query Search on LuLu Rules (exposes baseline timeout_ms truncation gap)
    if (luluWindow) {
      const target = luluWindow;
      results.push(
        await runBench('B5b', 'Narrowed AX Query Search ("Filter" on LuLu Rules)', async () => {
          const t0 = Date.now();
          const res = await callTool('desktop_inspect', {
            pid: target.pid,
            windowId: target.windowId,
            app: target.app,
            query: 'Filter',
          });
          const elapsedMs = Date.now() - t0;
          const body = getText(res);
          const foundFilter =
            body.includes('placeholder="Filter Rules"') ||
            (body.includes('Filter') && !body.includes('0 of ') && !body.includes('0 elements match'));
          assertOk(
            foundFilter,
            `AX query "Filter" missed toolbar search field (truncated before toolbar): ${body.split('\n').slice(-4).join(' | ')}`,
          );
          assertOk(
            elapsedMs < 6000,
            `B5b too slow (${elapsedMs} ms >= 6000 ms SLO)`,
          );
          return { elapsedMs, foundFilter: true };
        }),
      );
    } else {
      results.push({
        id: 'B5b',
        name: 'Narrowed AX Query Search ("Filter" on LuLu Rules)',
        status: 'SKIP',
        durationMs: 0,
        metrics: { reason: 'LuLu Rules window not open' },
      });
    }

    // B6: MCP App Hygiene & Failed-Goto Cleanup
    results.push(
      await runBench('B6', 'MCP App CSP/Payload Hygiene & Failed-Goto Cleanup', async () => {
        const res = (await client.readResource({ uri: 'ui://desk/observer.html' })) as {
          contents: Array<{ mimeType?: string; text?: string }>;
        };
        const html = res.contents[0]?.text || '';
        const mime = res.contents[0]?.mimeType || '';
        assertOk(mime === 'text/html;profile=mcp-app', `Unexpected MIME: ${mime}`);
        const htmlKiB = Math.round((Buffer.byteLength(html, 'utf8') / 1024) * 10) / 10;
        assertOk(htmlKiB > 0 && htmlKiB < 500, `observer.html too large: ${htmlKiB} KiB`);

        const externalScripts = html.match(/<(script|link)[^>]+(src|href)=["']https?:\/\//gi) ?? [];
        assertOk(externalScripts.length === 0, `Found external script/link tags: ${externalScripts.join(', ')}`);

        // Verify observer_get_state payload < 1 MiB
        const obsRes = await callTool('observer_get_state', {});
        const payloadBytes = Buffer.byteLength(JSON.stringify(obsRes), 'utf8');
        const payloadKiB = Math.round((payloadBytes / 1024) * 10) / 10;
        assertOk(payloadBytes < 1024 * 1024, `observer_get_state exceeds 1 MiB: ${payloadKiB} KiB`);

        // Verify failed goto leaves 0 ghost sessions
        const beforeResp = await apiFetch(`${benchBaseUrl}/api/state`);
        const beforeCount = ((await beforeResp.json()) as { sessions: unknown[] }).sessions.length;
        const badStart = await callTool('browser_session_start', {
          url: 'http://127.0.0.1:1',
          label: 'Bench-GhostCheck',
        });
        assertOk(Boolean(badStart.isError), 'Expected unreachable URL to error');
        const afterResp = await apiFetch(`${benchBaseUrl}/api/state`);
        const afterCount = ((await afterResp.json()) as { sessions: unknown[] }).sessions.length;
        assertOk(afterCount === beforeCount, `Ghost session leaked: ${beforeCount} -> ${afterCount}`);

        return {
          htmlKiB,
          externalTags: externalScripts.length,
          observerPayloadKiB: payloadKiB,
          ghostSessions: afterCount - beforeCount,
        };
      }),
    );

    // B7: Console Error Capture & Dynamic SPA Wait
    results.push(
      await runBench('B7', 'Console Error Capture & Dynamic SPA Wait', async () => {
        const start = await callTool('browser_session_start', {
          url: `${fixture.baseUrl}/spa`,
          profile: 'ephemeral',
          label: 'Bench-SPA',
        });
        const sid = parseSessionId(start);
        const waited = await callTool('browser_act', {
          sessionId: sid,
          action: 'wait_for',
          text: 'Delayed Ready',
          timeoutMs: 5000,
        });
        const body = getText(waited);
        assertOk(body.includes('Delayed Ready'), 'Dynamic button "Delayed Ready" not found after wait_for');
        assertOk(body.includes('BENCH_CONSOLE_ERR'), 'Console error BENCH_CONSOLE_ERR not captured');
        await callTool('browser_session_close', { sessionId: sid });
        return { dynamicNodeFound: true, consoleErrCaptured: true };
      }),
    );

    // B8: External Harness SSE Live Stream Latency
    results.push(
      await runBench('B8', 'External Harness SSE Live Stream Latency', async () => {
        const start = await callTool('browser_session_start', {
          url: `${fixture.baseUrl}/counter?agent=sse`,
          profile: 'ephemeral',
          label: 'Bench-SSE',
        });
        const sid = parseSessionId(start);

        const controller = new AbortController();
        const streamResp = await apiFetch(`${benchBaseUrl}/api/sessions/all/stream`, {
          signal: controller.signal,
        });
        assertOk(streamResp.ok && streamResp.body, 'Failed opening SSE stream');

        let actionMs: number | null = null;
        let snapshotMs: number | null = null;
        let triggerTs = 0;

        const reader = streamResp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        const readLoop = (async () => {
          try {
            while (actionMs === null || snapshotMs === null) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const chunks = buffer.split('\n\n');
              buffer = chunks.pop() ?? '';
              for (const chunk of chunks) {
                if (triggerTs === 0) continue;
                if (chunk.includes('event: action') && chunk.includes(sid) && actionMs === null) {
                  actionMs = Date.now() - triggerTs;
                }
                if (chunk.includes('event: snapshot') && chunk.includes(sid) && snapshotMs === null) {
                  snapshotMs = Date.now() - triggerTs;
                }
              }
            }
          } catch {
            // Aborted on completion/timeout.
          }
        })();

        // Give SSE subscription a moment to attach
        await new Promise((r) => setTimeout(r, 120));
        triggerTs = Date.now();
        await callTool('browser_act', { sessionId: sid, action: 'click', ref: 'b1' });

        await Promise.race([
          readLoop,
          new Promise((_, rej) => setTimeout(() => rej(new Error('SSE event timeout (2000ms)')), 2000)),
        ]);
        controller.abort();
        await callTool('browser_session_close', { sessionId: sid });

        assertOk(actionMs !== null && snapshotMs !== null, 'Missing action or snapshot SSE event');
        assertOk(actionMs < 1500 && snapshotMs < 1500, `SSE too slow: action=${actionMs}ms snapshot=${snapshotMs}ms`);

        return { actionEventMs: actionMs, snapshotEventMs: snapshotMs };
      }),
    );

    // B9: Multi-Client Shared Daemon Concurrency
    results.push(
      await runBench('B9', 'Multi-Client Shared Daemon Concurrency', async () => {
        const transport2 = new StdioClientTransport({
          command: process.execPath,
          args: [resolve(rootDir, 'dist/mcp/index.js')],
          env: {
            ...process.env,
            AGENT_DESK_DATA_DIR: dataDir,
            AGENT_DESK_PORT: String(benchPort),
            AGENT_DESK_HOST: '127.0.0.1',
            AGENT_DESK_KEYCHAIN_SERVICE: keychainService,
          },
          stderr: 'pipe',
        });
        const client2 = new Client(
          { name: 'agent-desk-bench-2', version: '0.1.0' },
          { capabilities: {} },
        );
        try {
          await client2.connect(transport2);
          const [s1, s2] = await Promise.all([
            callTool('browser_session_start', {
              url: `${fixture.baseUrl}/counter?agent=c1`,
              label: 'Bench-Client1',
            }),
            client2.callTool({
              name: 'browser_session_start',
              arguments: {
                url: `${fixture.baseUrl}/counter?agent=c2`,
                label: 'Bench-Client2',
              },
            }) as Promise<RawToolRes>,
          ]);
          const id1 = parseSessionId(s1);
          const id2 = parseSessionId(s2);
          assertOk(id1 !== id2, 'Expected distinct session IDs across MCP clients');

          // Both clients must see both sessions through the shared daemon
          const [st1, st2] = await Promise.all([
            callTool('desk_session_status', {}),
            client2.callTool({ name: 'desk_session_status', arguments: {} }) as Promise<RawToolRes>,
          ]);
          const st1Text = getText(st1);
          const st2Text = getText(st2);
          assertOk(st1Text.includes(id1) && st1Text.includes(id2), 'Client 1 missing shared session');
          assertOk(st2Text.includes(id1) && st2Text.includes(id2), 'Client 2 missing shared session');

          // Fast token-saving browser_act with includeImage=false
          const noImgAct = await callTool('browser_act', {
            sessionId: id1,
            action: 'click',
            ref: 'b1',
            includeImage: false,
          });
          assertOk(getImageSizeBytes(noImgAct) === 0, 'Expected includeImage=false to omit image block');
          assertOk(getText(noImgAct).includes('Count 1 (c1)'), 'includeImage=false click did not update DOM');

          await Promise.all([
            callTool('browser_session_close', { sessionId: id1 }),
            client2.callTool({ name: 'browser_session_close', arguments: { sessionId: id2 } }),
          ]);

          return { sharedSessionsSeen: 2, includeImageFalseBytes: 0 };
        } finally {
          await client2.close().catch(() => {});
        }
      }),
    );

    // B10: Desktop AX Diff Read (since="latest") & desktop_run_steps Policy Gate
    results.push(
      await runBench('B10', 'Desktop AX Diff Read & run_steps Policy Gate', async () => {
        let diffChars = -1;
        let fullChars = -1;
        if (luluWindow) {
          const fullRes = await callTool('desktop_inspect', {
            pid: luluWindow.pid,
            windowId: luluWindow.windowId,
            app: luluWindow.app,
            includeScreenshot: false,
          });
          const sid = parseSessionId(fullRes);
          fullChars = getText(fullRes).length;

          const diffRes = await callTool('desktop_inspect', {
            sessionId: sid,
            pid: luluWindow.pid,
            windowId: luluWindow.windowId,
            app: luluWindow.app,
            since: 'latest',
            includeScreenshot: false,
          });
          const diffText = getText(diffRes);
          diffChars = diffText.length;
          assertOk(
            !diffRes.isError && (diffText.includes('no change') || diffChars < fullChars),
            `Expected compact diff (< ${fullChars} chars), got ${diffChars} chars: ${diffText.slice(0, 200)}`,
          );
        }

        // deniedApps blocks run_steps immediately
        const blocked = await callTool('desktop_run_steps', {
          app: '1Password',
          steps: [{ tool: 'press_key', args: { key: 'escape' } }],
        });
        assertOk(
          Boolean(blocked.isError) && getText(blocked).toLowerCase().includes('blocked'),
          `Expected 1Password run_steps to be blocked, got: ${getText(blocked)}`,
        );

        // Untrusted app pauses run_steps for approval and denied aborts cleanly
        const runPromise = callTool('desktop_run_steps', {
          app: 'LuLu',
          steps: [{ tool: 'press_key', args: { key: 'escape' } }],
          observe: true,
        });
        const pending = await waitForPendingApproval(benchBaseUrl, benchToken, 'desktop_app', 'LuLu');
        await apiFetch(`${benchBaseUrl}/api/approvals/${pending.id}/resolve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'denied' }),
        });
        const denied = await runPromise;
        assertOk(
          Boolean(denied.isError) && getText(denied).toLowerCase().includes('denied'),
          `Expected denied desktop_run_steps error, got: ${getText(denied)}`,
        );

        return {
          fullChars,
          diffChars,
          deniedAppBlocked: true,
          runStepsDenyAborted: true,
        };
      }),
    );

    // B11: Responsive Layout Audit, Crop & Viewport Switch
    results.push(
      await runBench('B11', 'Responsive Layout Audit, Crop & Viewport Switch', async () => {
        const start = await callTool('browser_session_start', {
          url: `${fixture.baseUrl}/responsive`,
          preset: 'mobile',
          label: 'Bench-Mobile',
        });
        const sid = parseSessionId(start);

        const audit = await callTool('browser_inspect_layout', {
          sessionId: sid,
          selector: '#site-header',
          crop: true,
        });
        const sc = audit.structuredContent as {
          horizontalOverflowPx?: number;
          overflowingElements?: unknown[];
          headerOverlaps?: unknown[];
          brokenImages?: unknown[];
          networkErrors?: unknown[];
          target?: { selector?: string; computedStyles?: Record<string, string> };
        };
        assertOk((sc.horizontalOverflowPx ?? 0) > 0, `Expected mobile overflow > 0, got ${sc.horizontalOverflowPx}`);
        assertOk((sc.headerOverlaps?.length ?? 0) > 0, 'Expected mobile header button overlap');
        assertOk((sc.brokenImages?.length ?? 0) > 0, 'Expected broken image detection');
        assertOk((sc.networkErrors?.length ?? 0) > 0, 'Expected 404 network error detection');
        assertOk(sc.target?.selector === 'header#site-header', `Unexpected target selector: ${sc.target?.selector}`);
        assertOk(getImageSizeBytes(audit) > 0, 'Expected zoomed JPEG crop image');

        // Verify coordinate-based element pick (same path as Observer Pin element)
        const pickResp = await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/pick`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ x: 20, y: 20 }),
        });
        const picked = (await pickResp.json()) as { target?: { selector?: string } };
        assertOk(Boolean(picked.target?.selector), 'Pick by (x, y) returned no target element');

        // Switch same session to desktop preset -> overflow & overlap must clear
        await callTool('browser_configure', { sessionId: sid, preset: 'desktop' });
        const deskAudit = await callTool('browser_inspect_layout', {
          sessionId: sid,
          crop: false,
        });
        const deskSc = deskAudit.structuredContent as {
          horizontalOverflowPx?: number;
          headerOverlaps?: unknown[];
        };
        assertOk(deskSc.horizontalOverflowPx === 0, `Expected desktop overflow=0, got ${deskSc.horizontalOverflowPx}`);
        assertOk((deskSc.headerOverlaps?.length ?? 0) === 0, 'Expected desktop headerOverlaps=0');

        await callTool('browser_session_close', { sessionId: sid });
        return {
          mobileOverflowPx: sc.horizontalOverflowPx ?? 0,
          mobileOverlaps: sc.headerOverlaps?.length ?? 0,
          brokenImages: sc.brokenImages?.length ?? 0,
          cropKiB: Math.round((getImageSizeBytes(audit) / 1024) * 10) / 10,
          desktopOverflowPx: deskSc.horizontalOverflowPx ?? -1,
        };
      }),
    );

    // B12: Parallel Locale, Timezone, Dark Mode & Custom Headers
    results.push(
      await runBench('B12', 'Parallel Locale, Timezone, Dark Mode & Headers', async () => {
        const secretHeader = 'Bearer super-secret-hdr-token';
        const [ruStart, enStart] = await Promise.all([
          callTool('browser_session_start', {
            url: `${fixture.baseUrl}/headers-echo`,
            label: 'Bench-RU',
            locale: 'ru-RU',
            timezoneId: 'Europe/Moscow',
            colorScheme: 'dark',
            extraHeaders: {
              'X-Feature-Flag': 'beta',
              Authorization: secretHeader,
            },
          }),
          callTool('browser_session_start', {
            url: `${fixture.baseUrl}/headers-echo`,
            label: 'Bench-EN',
            locale: 'en-US',
            timezoneId: 'UTC',
            colorScheme: 'light',
            extraHeaders: {
              'X-Feature-Flag': 'control',
            },
          }),
        ]);
        const ruId = parseSessionId(ruStart);
        const enId = parseSessionId(enStart);

        const stateResp = await apiFetch(`${benchBaseUrl}/api/state?sessionId=${ruId}`);
        const stateJson = (await stateResp.text());
        assertOk(!stateJson.includes(secretHeader), 'Authorization header secret leaked into Observer state!');

        // Read actual echoed server/client values via HTTP pick/inspect
        const ruAudit = await callTool('browser_inspect_layout', {
          sessionId: ruId,
          selector: 'body',
          crop: false,
          checkOverflow: false,
        });
        const enAudit = await callTool('browser_inspect_layout', {
          sessionId: enId,
          selector: 'body',
          crop: false,
          checkOverflow: false,
        });
        const ruText = getText(ruAudit);
        const enText = getText(enAudit);

        assertOk(ruText.includes('"flag":"beta"'), `Expected beta flag in RU session, got:\n${ruText}`);
        assertOk(ruText.includes('"language":"ru-RU"') && ruText.includes('"dark":true'), `Expected ru-RU dark in RU session:\n${ruText}`);
        assertOk(enText.includes('"flag":"control"'), `Expected control flag in EN session, got:\n${enText}`);
        assertOk(enText.includes('"language":"en-US"') && enText.includes('"dark":false'), `Expected en-US light in EN session:\n${enText}`);

        await Promise.all([
          callTool('browser_session_close', { sessionId: ruId }),
          callTool('browser_session_close', { sessionId: enId }),
        ]);

        return {
          ruIsolated: true,
          enIsolated: true,
          authHeaderMasked: true,
        };
      }),
    );

    // B13: Interactive Manual Take-Over (Control mode) & Profile Save
    results.push(
      await runBench('B13', 'Interactive Manual Take-Over & Profile Save', async () => {
        const start = await callTool('browser_session_start', {
          url: `${fixture.baseUrl}/login`,
          profile: 'ephemeral',
          label: 'Bench-Manual',
        });
        const sid = parseSessionId(start);

        // Pause agent first (same as Observer Control toggle)
        await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/control`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'pause' }),
        });

        // Use interactive input to fill & submit while paused
        await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/input`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'click', x: 140, y: 100 }),
        });
        // Focus username input deterministically via Tab from document start if needed,
        // or locate exact coordinates via inspectLayout.
        const uBoxRes = await callTool('browser_inspect_layout', {
          sessionId: sid,
          selector: '#u',
          crop: false,
          checkOverflow: false,
        });
        const uRect = (uBoxRes.structuredContent as { target?: { rect?: { x: number; y: number; width: number; height: number } } }).target?.rect;
        const pBoxRes = await callTool('browser_inspect_layout', {
          sessionId: sid,
          selector: '#p',
          crop: false,
          checkOverflow: false,
        });
        const pRect = (pBoxRes.structuredContent as { target?: { rect?: { x: number; y: number; width: number; height: number } } }).target?.rect;
        assertOk(uRect && pRect, 'Missing #u or #p bounding rects');

        await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/input`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'click', x: uRect.x + 10, y: uRect.y + 8 }),
        });
        await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/input`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'insertText', text: BENCH_USERNAME }),
        });
        await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/input`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'click', x: pRect.x + 10, y: pRect.y + 8 }),
        });
        await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/input`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'insertText', text: BENCH_PASSWORD }),
        });
        const submitResp = await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/input`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'key', key: 'Enter' }),
        });
        const submitted = (await submitResp.json()) as { url?: string };
        assertOk(submitted.url?.endsWith('/dashboard'), `Expected /dashboard after manual input, got ${submitted.url}`);

        await callTool('browser_session_close', { sessionId: sid, saveProfile: 'manual-dev' });
        const reuse = await callTool('browser_session_start', {
          url: `${fixture.baseUrl}/dashboard`,
          profile: 'manual-dev',
          label: 'Bench-ReuseManual',
        });
        const reuseId = parseSessionId(reuse);
        assertOk(getText(reuse).includes('/dashboard'), 'manual-dev profile did not persist manual login');
        await callTool('browser_session_close', { sessionId: reuseId });

        return { manualLoginWhilePaused: true, savedProfileReused: true };
      }),
    );

    // B14: OAuth Popup Auto-Switch, File Upload & JS Eval
    results.push(
      await runBench('B14', 'OAuth Popup Auto-Switch, Upload & Eval', async () => {
        const tmpFile = join(dataDir, 'bench-upload.txt');
        await writeFile(tmpFile, 'agent-desk-upload-test\n', 'utf8');

        const start = await callTool('browser_session_start', {
          url: `${fixture.baseUrl}/advanced`,
          label: 'Bench-Advanced',
        });
        const sid = parseSessionId(start);

        // Open popup -> should auto-focus /popup
        const opened = await callTool('browser_act', {
          sessionId: sid,
          action: 'click',
          selector: '#open-oauth',
          includeImage: false,
        });
        assertOk(getText(opened).includes('/popup'), `Expected auto-switch to /popup, got:\n${getText(opened)}`);

        // Confirm popup -> closes itself & auto-returns to /advanced with OAUTH_OK
        const confirmed = await callTool('browser_act', {
          sessionId: sid,
          action: 'click',
          selector: '#oauth-confirm',
          includeImage: false,
        });
        assertOk(getText(confirmed).includes('/advanced'), `Expected auto-return to /advanced, got:\n${getText(confirmed)}`);

        const oauthEval = await callTool('browser_act', {
          sessionId: sid,
          action: 'eval',
          expression: 'document.getElementById("oauth-status").textContent',
          includeImage: false,
        });
        assertOk(getText(oauthEval).includes('OAUTH_OK'), `Expected OAUTH_OK from popup, got:\n${getText(oauthEval)}`);

        // File upload
        await callTool('browser_act', {
          sessionId: sid,
          action: 'upload',
          selector: '#file-input',
          files: [tmpFile],
          includeImage: false,
        });
        const fileEval = await callTool('browser_act', {
          sessionId: sid,
          action: 'eval',
          expression: 'document.getElementById("file-name").textContent',
          includeImage: false,
        });
        assertOk(getText(fileEval).includes('bench-upload.txt'), `Upload failed:\n${getText(fileEval)}`);

        await callTool('browser_session_close', { sessionId: sid });
        return { popupRoundTripOk: true, uploadOk: true, evalOk: true };
      }),
    );

    // B15: Policy Revoke & Keychain Credential Delete
    results.push(
      await runBench('B15', 'Policy Revoke & Credential Delete', async () => {
        const trustResp = await apiFetch(`${benchBaseUrl}/api/policies`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'trust_app', value: 'BenchDummyApp' }),
        });
        const trusted = (await trustResp.json()) as { policies: { trustedApps: string[] } };
        assertOk(trusted.policies.trustedApps.includes('BenchDummyApp'), 'trust_app failed');

        const untrustResp = await apiFetch(`${benchBaseUrl}/api/policies`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'untrust_app', value: 'BenchDummyApp' }),
        });
        const untrusted = (await untrustResp.json()) as { policies: { trustedApps: string[] } };
        assertOk(!untrusted.policies.trustedApps.includes('BenchDummyApp'), 'untrust_app failed');

        // Save and delete Keychain credential
        const saveResp = await apiFetch(`${benchBaseUrl}/api/credentials`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            origin: fixture.baseUrl,
            label: 'Bench Temp Delete',
            username: 'temp',
            password: 'temp-password-xyz',
            autoApprove: false,
          }),
        });
        const saved = (await saveResp.json()) as { credential: { id: string } };
        const delResp = await apiFetch(`${benchBaseUrl}/api/credentials/${saved.credential.id}`, {
          method: 'DELETE',
        });
        const delJson = (await delResp.json()) as { ok: boolean };
        assertOk(delJson.ok === true, 'Credential delete failed');

        const listRes = await callTool('browser_auth_list', { origin: fixture.baseUrl });
        assertOk(!getText(listRes).includes(saved.credential.id), 'Deleted credential still listed');

        return { trustAndRevokeOk: true, credentialDeleteOk: true };
      }),
    );

    // B16: Cyrillic insertText, Minimal Embed Mode & Direct SSE Frame Stream
    results.push(
      await runBench('B16', 'Cyrillic insertText, Embed & Direct SSE Frame', async () => {
        const start = await callTool('browser_session_start', {
          url: `${fixture.baseUrl}/login`,
          profile: 'ephemeral',
          label: 'Bench-LiveEmbed',
        });
        const sid = parseSessionId(start);

        const embedResp = await apiFetch(`${benchBaseUrl}/embed/session/${sid}?mode=web&chrome=minimal`);
        assertOk(embedResp.ok, `Minimal embed HTTP ${embedResp.status}`);
        const embedHtml = await embedResp.text();
        assertOk(embedHtml.includes('chrome-minimal'), 'Missing chrome-minimal support in embed HTML');
        const cspHeader = embedResp.headers.get('content-security-policy') || '';
        assertOk(cspHeader.includes('frame-ancestors'), 'Missing frame-ancestors header for iframe embed');

        const uBoxRes = await callTool('browser_inspect_layout', {
          sessionId: sid,
          selector: '#u',
          crop: false,
          checkOverflow: false,
        });
        const uRect = (uBoxRes.structuredContent as { target?: { rect?: { x: number; y: number } } }).target?.rect;
        assertOk(uRect, 'Missing #u rect');

        await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/input`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'click', x: uRect.x + 10, y: uRect.y + 8 }),
        });
        await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/input`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'insertText', text: 'Привет мир' }),
        });
        const valCheck = await callTool('browser_act', {
          sessionId: sid,
          action: 'eval',
          expression: 'document.getElementById("u").value',
          includeImage: false,
        });
        assertOk(getText(valCheck).includes('Привет мир'), `Cyrillic insertText failed:\n${getText(valCheck)}`);

        // Verify direct SSE snapshot frame arrives inline (< 500ms)
        const ctrl = new AbortController();
        const streamResp = await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/stream`, { signal: ctrl.signal });
        assertOk(streamResp.ok && streamResp.body, 'Failed opening session SSE stream');
        const reader = streamResp.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let frameMs = -1;
        let triggerTs = 0;

        const waitFrame = (async () => {
          while (frameMs < 0) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const chunks = buf.split('\n\n');
            buf = chunks.pop() ?? '';
            for (const chunk of chunks) {
              if (triggerTs > 0 && chunk.includes('event: snapshot') && chunk.includes('dataBase64')) {
                frameMs = Date.now() - triggerTs;
                break;
              }
            }
          }
        })();

        await new Promise((r) => setTimeout(r, 120));
        triggerTs = Date.now();
        await apiFetch(`${benchBaseUrl}/api/sessions/${sid}/input`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'insertText', text: '!' }),
        });
        await Promise.race([
          waitFrame,
          new Promise((_, rej) => setTimeout(() => rej(new Error('Inline SSE snapshot timeout')), 1500)),
        ]);
        ctrl.abort();
        assertOk(frameMs >= 0 && frameMs < 500, `Inline SSE snapshot too slow: ${frameMs}ms`);

        await callTool('browser_session_close', { sessionId: sid });
        return { embedOk: true, cyrillicOk: true, inlineSseFrameMs: frameMs };
      }),
    );

    // B17: Agent Handoff Loop (Blocking & Non-Blocking) & Compact Inline Card
    results.push(
      await runBench('B17', 'Agent Handoff Loop & Compact Inline Card', async () => {
        const cardRes = (await client.readResource({ uri: 'ui://desk/card.html' })) as {
          contents: Array<{ mimeType?: string; text?: string }>;
        };
        const cardHtml = cardRes.contents[0]?.text || '';
        assertOk(cardRes.contents[0]?.mimeType === 'text/html;profile=mcp-app', 'Unexpected card MIME');
        const cardKiB = Math.round((Buffer.byteLength(cardHtml, 'utf8') / 1024) * 10) / 10;
        assertOk(cardKiB > 0 && cardKiB < 450, `card.html too large: ${cardKiB} KiB`);
        const cardExternal = cardHtml.match(/<(script|link)[^>]+(src|href)=["']https?:\/\//gi) ?? [];
        assertOk(cardExternal.length === 0, `card.html has external tags: ${cardExternal.join(', ')}`);

        const start = await callTool('browser_session_start', {
          url: `${fixture.baseUrl}/login`,
          profile: 'ephemeral',
          label: 'Bench-Handoff',
        });
        const sid = parseSessionId(start);

        const cardHttp = await apiFetch(`${benchBaseUrl}/card/session/${sid}?mode=web`);
        assertOk(cardHttp.ok, `Card HTTP ${cardHttp.status}`);
        assertOk(
          (cardHttp.headers.get('content-security-policy') || '').includes('frame-ancestors'),
          'Card missing frame-ancestors header',
        );

        // Non-blocking handoff
        const nbRes = await callTool('desk_request_handoff', {
          sessionId: sid,
          kind: 'login',
          title: 'Sign in test',
          instructions: 'Complete login and press Done',
          wait: false,
        });
        const nbHandoffId = (nbRes.structuredContent as { handoff?: { id?: string } }).handoff?.id;
        assertOk(nbHandoffId, 'Missing non-blocking handoff id');

        const st1 = (await (await apiFetch(`${benchBaseUrl}/api/state?sessionId=${sid}`)).json()) as {
          handoffs: Array<{ id: string }>;
          sessions: Array<{ id: string; status: string }>;
        };
        assertOk(st1.handoffs.some((h) => h.id === nbHandoffId), 'Pending handoff missing from /api/state');
        assertOk(
          st1.sessions.find((s) => s.id === sid)?.status === 'waiting_human',
          'Expected session status waiting_human',
        );

        await apiFetch(`${benchBaseUrl}/api/handoffs/${nbHandoffId}/resolve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ outcome: 'completed', saveProfile: 'handoff-dev' }),
        });

        const st2 = (await (await apiFetch(`${benchBaseUrl}/api/state?sessionId=${sid}`)).json()) as {
          handoffs: Array<{ id: string }>;
          sessions: Array<{ id: string; status: string }>;
        };
        assertOk(!st2.handoffs.some((h) => h.id === nbHandoffId), 'Resolved handoff still pending');
        assertOk(
          st2.sessions.find((s) => s.id === sid)?.status === 'running',
          'Expected session status back to running',
        );

        // Blocking handoff resumes automatically
        const blockPromise = callTool('desk_request_handoff', {
          sessionId: sid,
          kind: '2fa',
          title: 'Confirm 2FA',
          instructions: 'Enter OTP',
          wait: true,
          timeoutMs: 10_000,
        });
        let blockId = '';
        const deadline = Date.now() + 4000;
        while (!blockId && Date.now() < deadline) {
          const st = (await (await apiFetch(`${benchBaseUrl}/api/state`)).json()) as {
            handoffs: Array<{ id: string; kind: string }>;
          };
          blockId = st.handoffs.find((h) => h.kind === '2fa')?.id || '';
          if (!blockId) await new Promise((r) => setTimeout(r, 60));
        }
        assertOk(blockId, 'Blocking handoff never appeared in /api/state');

        await apiFetch(`${benchBaseUrl}/api/handoffs/${blockId}/resolve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ outcome: 'completed' }),
        });
        const blockRes = await blockPromise;
        assertOk(
          (blockRes.structuredContent as { handoff?: { status?: string } }).handoff?.status === 'completed',
          'Blocking handoff did not resolve with completed',
        );

        await callTool('browser_session_close', { sessionId: sid });
        return { cardKiB, nonBlockingOk: true, blockingOk: true };
      }),
    );

    // B18: Localhost Auth, Origin/Host Guard & File Permissions
    results.push(
      await runBench('B18', 'Localhost Auth, Origin Guard & File Permissions', async () => {
        const healthResp = await fetch(`${benchBaseUrl}/health`);
        assertOk(healthResp.ok, `/health failed: HTTP ${healthResp.status}`);
        const healthText = await healthResp.text();
        assertOk(!healthText.includes(benchToken), '/health leaked auth token!');

        const unauthApi = await fetch(`${benchBaseUrl}/api/state`);
        assertOk(unauthApi.status === 401, `Expected 401 on unauth /api/state, got ${unauthApi.status}`);

        const unauthUi = await fetch(`${benchBaseUrl}/ui`);
        assertOk(unauthUi.status === 401, `Expected 401 on unauth /ui, got ${unauthUi.status}`);

        const evilOrigin = await apiFetch(`${benchBaseUrl}/api/state`, {
          headers: { Origin: 'https://evil.example.com' },
        });
        assertOk(evilOrigin.status === 403, `Expected 403 for evil Origin, got ${evilOrigin.status}`);

        const dataDirMode = (await stat(dataDir)).mode & 0o777;
        const profilesMode = (await stat(join(dataDir, 'profiles'))).mode & 0o777;
        const tokenMode = (await stat(join(dataDir, 'auth-token'))).mode & 0o777;
        assertOk(dataDirMode === 0o700, `Expected dataDir mode 0700, got 0${dataDirMode.toString(8)}`);
        assertOk(profilesMode === 0o700, `Expected profiles mode 0700, got 0${profilesMode.toString(8)}`);
        assertOk(tokenMode === 0o600, `Expected auth-token mode 0600, got 0${tokenMode.toString(8)}`);

        return {
          unauthApiStatus: unauthApi.status,
          unauthUiStatus: unauthUi.status,
          evilOriginStatus: evilOrigin.status,
          dataDirMode: `0${dataDirMode.toString(8)}`,
          tokenMode: `0${tokenMode.toString(8)}`,
        };
      }),
    );

    // B19: Shadow DOM, Same-Origin iframe & Download Capture
    results.push(
      await runBench('B19', 'Shadow DOM, Same-Origin iframe & Download Capture', async () => {
        const start = await callTool('browser_session_start', {
          url: `${fixture.baseUrl}/shadow-iframe`,
          profile: 'ephemeral',
          label: 'Bench-ShadowIframe',
        });
        const sid = parseSessionId(start);
        const startText = getText(start);

        const shadowMatch = startText.match(/\[(b\d+)\]\s+button\s+"Shadow Action"\s+\(shadow\)/);
        assertOk(shadowMatch, `Shadow button ref not found in snapshot:\n${startText}`);
        const frameInputMatch = startText.match(/\[(b\d+)\]\s+textbox\s+"Frame Note"\s+\(frame:editor-frame\)/);
        assertOk(frameInputMatch, `Iframe input ref not found in snapshot:\n${startText}`);
        const frameBtnMatch = startText.match(/\[(b\d+)\]\s+button\s+"Save Frame"\s+\(frame:editor-frame\)/);
        assertOk(frameBtnMatch, `Iframe button ref not found in snapshot:\n${startText}`);
        const dlMatch = startText.match(/\[(b\d+)\]\s+link\s+"Download Report"/);
        assertOk(dlMatch, `Download link ref not found in snapshot:\n${startText}`);

        // Interact with Shadow DOM button
        await callTool('browser_act', { sessionId: sid, action: 'click', ref: shadowMatch[1] });
        const shadowCheck = await callTool('browser_act', {
          sessionId: sid,
          action: 'eval',
          expression: 'document.getElementById("shadow-result").textContent',
          includeImage: false,
        });
        assertOk(getText(shadowCheck).includes('SHADOW_OK'), `Shadow click failed:\n${getText(shadowCheck)}`);

        // Interact with iframe input + button
        await callTool('browser_act', {
          sessionId: sid,
          action: 'fill',
          ref: frameInputMatch[1],
          value: 'hello-frame',
          includeImage: false,
        });
        await callTool('browser_act', {
          sessionId: sid,
          action: 'click',
          ref: frameBtnMatch[1],
          includeImage: false,
        });
        const frameCheck = await callTool('browser_act', {
          sessionId: sid,
          action: 'eval',
          expression: 'document.querySelector("iframe").contentDocument.getElementById("frame-status").textContent',
          includeImage: false,
        });
        assertOk(getText(frameCheck).includes('SAVED:hello-frame'), `Iframe act failed:\n${getText(frameCheck)}`);

        // Trigger download and verify capture
        await callTool('browser_act', { sessionId: sid, action: 'click', ref: dlMatch[1], includeImage: false });
        let dlText = '';
        const dlDeadline = Date.now() + 3000;
        while (Date.now() < dlDeadline) {
          const snap = await callTool('browser_snapshot', { sessionId: sid, includeImage: false });
          dlText = getText(snap);
          if (dlText.includes('report.txt')) break;
          await new Promise((r) => setTimeout(r, 120));
        }
        assertOk(dlText.includes('report.txt'), `Downloaded file report.txt not surfaced in snapshot:\n${dlText}`);

        await callTool('browser_session_close', { sessionId: sid });
        return {
          shadowOk: true,
          iframeOk: true,
          downloadCaptured: true,
        };
      }),
    );
  } finally {
    // Cleanup MCP client
    await client.close().catch(() => {});

    // Cleanup any Keychain entries we created
    for (const id of createdCredIds) {
      await execFileAsync('/usr/bin/security', [
        'delete-generic-password',
        '-s',
        keychainService,
        '-a',
        id,
      ]).catch(() => {});
    }

    // Terminate isolated bench daemon
    try {
      const pidText = (await readFile(join(dataDir, 'daemon.pid'), 'utf8')).trim();
      const pid = Number(pidText);
      if (Number.isFinite(pid) && pid > 0) {
        process.kill(pid, 'SIGTERM');
      }
    } catch {
      // Daemon may have already exited.
    }

    await fixture.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }

  const totalMs = Date.now() - runStart;
  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const skipped = results.filter((r) => r.status === 'SKIP').length;

  const summary = {
    timestamp: new Date().toISOString(),
    totalMs,
    passed,
    failed,
    skipped,
    total: results.length,
    results,
  };

  const resultsDir = resolve(rootDir, 'benchmarks/results');
  await mkdir(resultsDir, { recursive: true });
  const stamp = summary.timestamp.replace(/[:.]/g, '-');
  await writeFile(join(resultsDir, 'latest.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  await writeFile(join(resultsDir, `run-${stamp}.json`), JSON.stringify(summary, null, 2) + '\n', 'utf8');

  console.log('\n# Agent Desk Benchmark Scorecard\n');
  console.log('| ID | Benchmark | Status | Time | Metrics / Notes |');
  console.log('| --- | --- | --- | --- | --- |');
  for (const r of results) {
    const metricsStr =
      r.status === 'FAIL'
        ? `ERROR: ${r.error}`
        : Object.entries(r.metrics)
            .map(([k, v]) => `${k}=${v}`)
            .join(', ');
    console.log(`| ${r.id} | ${r.name} | **${r.status}** | ${r.durationMs} ms | ${metricsStr} |`);
  }
  console.log(`\nSummary: ${passed} passed, ${failed} failed, ${skipped} skipped (total ${totalMs} ms)`);
  console.log(`Saved: benchmarks/results/latest.json`);
}

main().catch((err) => {
  console.error('[bench] fatal:', err);
  process.exit(1);
});
