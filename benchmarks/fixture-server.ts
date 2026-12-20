import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export const BENCH_USERNAME = 'admin';
export const BENCH_PASSWORD = 'bench-secret-99';

export interface FixtureServerHandle {
  server: Server;
  baseUrl: string;
  close(): Promise<void>;
}

export function startFixtureServer(): Promise<FixtureServerHandle> {
  const validTokens = new Set<string>();

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const path = reqUrl.pathname;

    if (req.method === 'POST' && path === '/login') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const params = new URLSearchParams(body);
        const user = params.get('username');
        const pass = params.get('password');
        if (user === BENCH_USERNAME && pass === BENCH_PASSWORD) {
          const token = `tok_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          validTokens.add(token);
          res.writeHead(302, {
            Location: '/dashboard',
            'Set-Cookie': `bench_sess=${token}; Path=/; HttpOnly`,
          });
          res.end();
        } else {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><html><title>Login Failed</title><body>
            <h1>Sign In</h1>
            <div role="alert" id="err">Invalid credentials</div>
            <form method="POST" action="/login">
              <label for="u">Username</label>
              <input id="u" name="username" type="text" />
              <label for="p">Password</label>
              <input id="p" name="password" type="password" />
              <button type="submit">Sign in</button>
            </form>
          </body></html>`);
        }
      });
      return;
    }

    if (path === '/dashboard') {
      const cookie = req.headers.cookie || '';
      const match = cookie.match(/bench_sess=([^;]+)/);
      if (!match || !validTokens.has(match[1])) {
        res.writeHead(302, { Location: '/login' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><title>Bench Dashboard</title><body>
        <h1>Welcome Admin</h1>
        <p id="status">Authenticated session active</p>
        <button id="dash-btn" onclick="this.dataset.clicks=(Number(this.dataset.clicks||0)+1);document.getElementById('dash-count').textContent=this.dataset.clicks">Ping Dashboard</button>
        <span id="dash-count">0</span>
        <a href="/login">Back to login</a>
      </body></html>`);
      return;
    }

    if (path === '/counter') {
      const agent = (reqUrl.searchParams.get('agent') || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><title>Counter ${agent}</title><body style="font-family:sans-serif;padding:24px">
        <h1>Agent ${agent}</h1>
        <p>Count: <strong id="val">0</strong></p>
        <button id="inc" onclick="const n=Number(localStorage.getItem('cnt')||'0')+1;localStorage.setItem('cnt',String(n));localStorage.setItem('owner','${agent}');document.getElementById('val').textContent=n;document.getElementById('inc').textContent='Count '+n+' (${agent})'">Count 0 (${agent})</button>
        <script>
          const saved=localStorage.getItem('cnt')||'0';
          document.getElementById('val').textContent=saved;
          document.getElementById('inc').textContent='Count '+saved+' (${agent})';
        </script>
      </body></html>`);
      return;
    }

    if (path === '/responsive') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Responsive Fixture</title><style>
        body { margin: 0; font-family: sans-serif; }
        header { display: flex; align-items: center; gap: 12px; padding: 12px; background: #1e293b; color: #fff; position: relative; }
        .wide-banner { width: 520px; background: #ef4444; color: #fff; padding: 8px; }
        .hdr-btn { padding: 8px 14px; background: #3b82f6; color: #fff; border: 0; border-radius: 6px; }
        @media (max-width: 500px) {
          #btn-b { margin-left: -30px; }
        }
        @media (min-width: 900px) {
          .wide-banner { width: 100%; box-sizing: border-box; }
        }
      </style></head><body>
        <header id="site-header">
          <strong id="brand">Logo</strong>
          <button id="btn-a" class="hdr-btn">Action A</button>
          <button id="btn-b" class="hdr-btn">Action B</button>
        </header>
        <div class="wide-banner" id="overflow-box">Wide content that overflows mobile viewport</div>
        <img id="broken-img" src="/missing-image.png" alt="Missing banner" width="120" height="40" />
      </body></html>`);
      return;
    }

    if (path === '/missing-image.png') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }

    if (path === '/headers-echo') {
      const acceptLang = req.headers['accept-language'] || '';
      const flag = req.headers['x-feature-flag'] || '';
      const authPresent = Boolean(req.headers['authorization']);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><title>Headers Echo</title><body>
        <pre id="server-echo">${JSON.stringify({ acceptLang, flag, authPresent })}</pre>
        <pre id="client-echo"></pre>
        <script>
          document.getElementById('client-echo').textContent = JSON.stringify({
            language: navigator.language,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            dark: window.matchMedia('(prefers-color-scheme: dark)').matches
          });
        </script>
      </body></html>`);
      return;
    }

    if (path === '/popup') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><title>OAuth Popup</title><body>
        <h1>Authorize OAuth</h1>
        <button id="oauth-confirm" onclick="if(window.opener){window.opener.postMessage('OAUTH_OK','*');}window.close();">Confirm OAuth</button>
      </body></html>`);
      return;
    }

    if (path === '/advanced') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><title>Advanced Fixture</title><body style="font-family:sans-serif;padding:24px">
        <h1>Advanced Controls</h1>
        <button id="open-oauth" onclick="window.open('/popup','oauth','width=400,height=400')">Open OAuth Popup</button>
        <div id="oauth-status">PENDING</div>
        <hr />
        <input id="file-input" type="file" onchange="document.getElementById('file-name').textContent=this.files[0]?this.files[0].name:'none'" />
        <div id="file-name">none</div>
        <script>
          window.addEventListener('message', (ev) => {
            if (ev.data === 'OAUTH_OK') {
              document.getElementById('oauth-status').textContent = 'OAUTH_OK';
            }
          });
        </script>
      </body></html>`);
      return;
    }

    if (path === '/spa') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><title>SPA Fixture</title><body style="font-family:sans-serif;padding:24px">
        <h1>Dynamic SPA</h1>
        <div id="mount">Loading…</div>
        <script>
          console.error('BENCH_CONSOLE_ERR: simulated client error');
          setTimeout(() => {
            const btn = document.createElement('button');
            btn.id = 'ready-btn';
            btn.textContent = 'Delayed Ready';
            document.getElementById('mount').innerHTML = '';
            document.getElementById('mount').appendChild(btn);
          }, 400);
        </script>
      </body></html>`);
      return;
    }

    if (path === '/iframe-child') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><title>Iframe Child</title><body style="font-family:sans-serif;padding:12px">
        <input id="frame-input" type="text" placeholder="Frame Note" />
        <button id="frame-btn" onclick="document.getElementById('frame-status').textContent='SAVED:' + document.getElementById('frame-input').value">Save Frame</button>
        <div id="frame-status">IDLE</div>
      </body></html>`);
      return;
    }

    if (path === '/download-sample') {
      const content = 'AGENT_DESK_DOWNLOAD_OK\n';
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="report.txt"',
        'Content-Length': String(Buffer.byteLength(content, 'utf8')),
      });
      res.end(content);
      return;
    }

    if (path === '/shadow-iframe') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><title>Shadow & Iframe Fixture</title><body style="font-family:sans-serif;padding:24px">
        <h1>Shadow DOM + Iframe + Download</h1>
        <div id="shadow-host"></div>
        <div id="shadow-result">SHADOW_PENDING</div>
        <iframe name="editor-frame" src="/iframe-child" width="420" height="120" style="border:1px solid #ccc;margin-top:12px"></iframe>
        <div style="margin-top:12px">
          <a id="dl-link" href="/download-sample" download="report.txt">Download Report</a>
        </div>
        <script>
          const host = document.getElementById('shadow-host');
          const root = host.attachShadow({ mode: 'open' });
          const btn = document.createElement('button');
          btn.id = 'shadow-btn';
          btn.textContent = 'Shadow Action';
          btn.addEventListener('click', () => {
            document.getElementById('shadow-result').textContent = 'SHADOW_OK';
          });
          root.appendChild(btn);
        </script>
      </body></html>`);
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><title>Bench Login</title><body style="font-family:sans-serif;padding:24px">
      <h1>Bench Sign In</h1>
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
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      resolveListen({
        server,
        baseUrl,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          }),
      });
    });
  });
}
