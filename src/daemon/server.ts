import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentDeskConfig } from '../shared/config.js';
import type {
  ApprovalDecision,
  InteractiveInputEvent,
  RpcRequest,
  SessionControlAction,
} from '../shared/types.js';
import type { SaveCredentialInput } from './keychain-vault.js';
import type { AgentDeskHub } from './hub.js';
import { encodeBinaryFrame, MiniWebSocket } from './ws-mini.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultUiHtmlPath = resolve(__dirname, '..', 'observer.html');
const defaultCardHtmlPath = resolve(__dirname, '..', 'card.html');
const AUTH_COOKIE_NAME = 'agent_desk_token';
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

export interface HubHttpServerOptions {
  authToken?: string;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        rejectBody(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolveBody({});
        return;
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on('error', rejectBody);
  });
}

function isLoopbackHostHeader(req: IncomingMessage): boolean {
  const host = (req.headers.host || '').trim();
  if (!host) return true;
  return LOOPBACK_HOST_RE.test(host);
}

function getAllowedCorsOrigin(req: IncomingMessage, config: AgentDeskConfig): {
  originHeader?: string;
  allowed: boolean;
} {
  const origin = req.headers.origin;
  if (!origin) return { allowed: true };
  if (LOOPBACK_ORIGIN_RE.test(origin)) {
    return { originHeader: origin, allowed: true };
  }
  if (config.allowedOrigins.includes(origin)) {
    return { originHeader: origin, allowed: true };
  }
  return { originHeader: origin, allowed: false };
}

function applyCorsHeaders(
  headers: Record<string, string>,
  originHeader?: string,
): Record<string, string> {
  if (originHeader) {
    headers['Access-Control-Allow-Origin'] = originHeader;
    headers['Vary'] = 'Origin';
    headers['Access-Control-Allow-Headers'] =
      'Content-Type, Authorization, X-Agent-Desk-Token';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, DELETE, OPTIONS';
  }
  return headers;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) result[key] = decodeURIComponent(val);
  }
  return result;
}

function tokensEqual(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function extractAuth(
  req: IncomingMessage,
  url: URL,
): { token?: string; source?: 'header' | 'query' | 'cookie' } {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    return { token: authHeader.slice(7).trim(), source: 'header' };
  }
  const customHeader = req.headers['x-agent-desk-token'];
  if (typeof customHeader === 'string' && customHeader.trim()) {
    return { token: customHeader.trim(), source: 'header' };
  }
  const queryToken = url.searchParams.get('token');
  if (queryToken) {
    return { token: queryToken.trim(), source: 'query' };
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[AUTH_COOKIE_NAME]) {
    return { token: cookies[AUTH_COOKIE_NAME], source: 'cookie' };
  }
  return {};
}

function buildFrameAncestorsCsp(config: AgentDeskConfig): string {
  const extras = config.allowedOrigins.filter((o) => /^https?:\/\//i.test(o));
  const sources = ["'self'", 'http://127.0.0.1:*', 'http://localhost:*', ...extras];
  return `frame-ancestors ${sources.join(' ')}`;
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  originHeader?: string,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(
    status,
    applyCorsHeaders(
      {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
      originHeader,
    ),
  );
  res.end(body);
}

function sendUnauthorizedHtml(res: ServerResponse): void {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Agent Desk — Auth required</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;background:#0f1115;color:#e5e7eb;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px}
.box{max-width:440px;background:#161920;border:1px solid #2a2f3a;border-radius:12px;padding:24px}
h1{font-size:16px;margin:0 0 8px}p{font-size:13px;line-height:1.5;color:#9ca3af;margin:0 0 12px}
code{background:#232833;color:#f3f4f6;padding:2px 6px;border-radius:6px;font-size:12px}</style></head>
<body><div class="box"><h1>Agent Desk authentication required</h1>
<p>This local Observer URL requires a per-boot session token to protect your browser sessions and policies from unauthorized localhost pages.</p>
<p>Open it from the Agent Desk inline card inside your harness, or run <code>agent-desk ui --open</code> in your terminal.</p></div></body></html>`;
  res.writeHead(401, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function serveHtmlFile(
  res: ServerResponse,
  filePath: string,
  config: AgentDeskConfig,
  authToken?: string,
): Promise<void> {
  let html = await readFile(filePath, 'utf8');
  const headers: Record<string, string> = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': buildFrameAncestorsCsp(config),
  };
  if (authToken) {
    const safeToken = authToken.replace(/[^a-zA-Z0-9_-]/g, '');
    headers['Set-Cookie'] = `${AUTH_COOKIE_NAME}=${safeToken}; Path=/; HttpOnly; SameSite=Lax`;
    const metaTag = `<meta name="agent-desk-token" content="${safeToken}" />`;
    html = html.includes('</head>') ? html.replace('</head>', `  ${metaTag}\n</head>`) : `${metaTag}\n${html}`;
  }
  res.writeHead(200, headers);
  res.end(html);
}

export function createHubHttpServer(
  hub: AgentDeskHub,
  options: HubHttpServerOptions = {},
): Server {
  const requiredToken = options.authToken ?? hub.authToken;

  const server = createServer(async (req, res) => {
    let originHeader: string | undefined;
    try {
      const method = req.method || 'GET';
      const url = new URL(req.url || '/', `http://${hub.config.host}:${hub.config.port}`);
      const path = url.pathname;

      if (!isLoopbackHostHeader(req)) {
        sendJson(res, 403, { ok: false, error: 'Forbidden host header' });
        return;
      }

      const cors = getAllowedCorsOrigin(req, hub.config);
      if (!cors.allowed) {
        sendJson(res, 403, { ok: false, error: 'Forbidden origin' });
        return;
      }
      originHeader = cors.originHeader;

      if (method === 'OPTIONS') {
        res.writeHead(204, applyCorsHeaders({}, originHeader));
        res.end();
        return;
      }

      if (method === 'GET' && path === '/health') {
        const desktopDriver = await hub.desktop.getStatus(false);
        sendJson(
          res,
          200,
          {
            ok: true,
            pid: process.pid,
            port: hub.config.port,
            ...(hub.version ? { version: hub.version } : {}),
            ...(hub.buildStamp ? { buildStamp: hub.buildStamp } : {}),
            sessionsCount: hub.sessions.activeCount(),
            desktopDriverStatus: desktopDriver,
          },
          originHeader,
        );
        return;
      }

      const isHtmlRoute =
        method === 'GET' &&
        (/^\/card\/session\/[^/]+$/.test(path) ||
          path === '/' ||
          path === '/ui' ||
          /^\/embed\/session\/[^/]+$/.test(path) ||
          /^\/s\/[^/]+$/.test(path));

      if (requiredToken) {
        const extracted = extractAuth(req, url);
        const authed = tokensEqual(extracted.token, requiredToken);
        if (!authed) {
          if (isHtmlRoute) {
            sendUnauthorizedHtml(res);
          } else {
            sendJson(res, 401, { ok: false, error: 'Unauthorized: missing or invalid Agent Desk token' }, originHeader);
          }
          return;
        }
        if (
          !isHtmlRoute &&
          extracted.source === 'cookie' &&
          String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site'
        ) {
          sendJson(res, 403, { ok: false, error: 'Cross-site cookie request denied' }, originHeader);
          return;
        }
      }

      if (method === 'POST' && path === '/rpc/call') {
        const body = (await readJsonBody(req)) as unknown as RpcRequest;
        if (!body || typeof body.method !== 'string') {
          sendJson(res, 400, { ok: false, error: 'Missing RPC method' }, originHeader);
          return;
        }
        try {
          const result = await hub.dispatchRpc(body.method, body.params ?? {});
          sendJson(res, 200, { ok: true, result }, originHeader);
        } catch (err) {
          sendJson(
            res,
            200,
            {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            },
            originHeader,
          );
        }
        return;
      }

      if (method === 'GET' && path === '/api/state') {
        const sessionId = url.searchParams.get('sessionId');
        const probe = url.searchParams.get('probeDesktop') === '1';
        const includeAllThumbs = url.searchParams.get('thumbs') === '1';
        const namespace = url.searchParams.get('namespace') || undefined;
        const state = await hub.getObserverState(sessionId, probe, includeAllThumbs, false, namespace);
        sendJson(res, 200, state, originHeader);
        return;
      }

      const frameMatch = path.match(/^\/api\/sessions\/([^/]+)\/frame\.jpg$/);
      if (method === 'GET' && frameMatch) {
        const sessionId = decodeURIComponent(frameMatch[1]);
        const frame = hub.sessions.getSnapshot(sessionId);
        if (!frame) {
          sendJson(res, 404, { ok: false, error: `No snapshot for session: ${sessionId}` }, originHeader);
          return;
        }
        const etag = `"${frame.ts}"`;
        const exposeHeaders =
          'ETag, X-Agent-Desk-Frame-Width, X-Agent-Desk-Frame-Height, X-Agent-Desk-Frame-Ts';
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(
            304,
            applyCorsHeaders(
              {
                ETag: etag,
                'Cache-Control': 'no-store',
                'Access-Control-Expose-Headers': exposeHeaders,
              },
              originHeader,
            ),
          );
          res.end();
          return;
        }
        const buf = Buffer.from(frame.dataBase64, 'base64');
        res.writeHead(
          200,
          applyCorsHeaders(
            {
              'Content-Type': frame.mimeType,
              'Content-Length': String(buf.byteLength),
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              ETag: etag,
              'X-Agent-Desk-Frame-Width': String(frame.width),
              'X-Agent-Desk-Frame-Height': String(frame.height),
              'X-Agent-Desk-Frame-Ts': String(frame.ts),
              'Access-Control-Expose-Headers': exposeHeaders,
            },
            originHeader,
          ),
        );
        res.end(buf);
        return;
      }

      const streamMatch = path.match(/^\/api\/sessions\/([^/]+)\/stream$/);
      if (method === 'GET' && streamMatch) {
        const targetId = decodeURIComponent(streamMatch[1]);
        const metaOnly = url.searchParams.get('metaOnly') === '1';
        const namespace = url.searchParams.get('namespace') || undefined;
        res.writeHead(
          200,
          applyCorsHeaders(
            {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Content-Type-Options': 'nosniff',
            },
            originHeader,
          ),
        );
        res.write('retry: 1500\n\n');

        const sendEvent = (event: string, data: unknown) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        const initial = await hub.getObserverState(
          targetId === 'all' ? null : targetId,
          false,
          false,
          false,
          namespace,
        );
        const initialPayload =
          metaOnly && initial.snapshot
            ? { ...initial, snapshot: { ...initial.snapshot, dataBase64: '' } }
            : initial;
        sendEvent('state', initialPayload);

        const screencastIds: string[] = [];
        if (targetId !== 'all') {
          const s = hub.sessions.get(targetId);
          if (s?.kind === 'browser' && (!namespace || s.namespace === namespace)) {
            screencastIds.push(targetId);
            void hub.browser.startScreencast(targetId, 'preview');
          }
        } else if (initial.selectedSessionId) {
          const s = hub.sessions.get(initial.selectedSessionId);
          if (s?.kind === 'browser') {
            screencastIds.push(s.id);
            void hub.browser.startScreencast(s.id, 'preview');
          }
        }

        const unsubscribe = hub.sessions.subscribe((event) => {
          if (
            targetId !== 'all' &&
            'sessionId' in event &&
            event.sessionId !== targetId
          ) {
            return;
          }
          if (namespace && 'sessionId' in event) {
            const sess = hub.sessions.get(event.sessionId);
            if (sess && sess.namespace !== namespace) return;
          }
          if (metaOnly && event.type === 'snapshot') {
            sendEvent('snapshot', {
              type: 'snapshot',
              sessionId: event.sessionId,
              frame: { ...event.frame, dataBase64: '' },
            });
            return;
          }
          sendEvent(event.type, event);
        });

        const heartbeat = setInterval(() => {
          res.write(': ping\n\n');
        }, 15_000);
        heartbeat.unref?.();

        req.on('close', () => {
          clearInterval(heartbeat);
          unsubscribe();
          for (const sid of screencastIds) {
            void hub.browser.stopScreencast(sid, 'preview');
          }
        });
        return;
      }

      const controlMatch = path.match(/^\/api\/sessions\/([^/]+)\/control$/);
      if (method === 'POST' && controlMatch) {
        const sessionId = decodeURIComponent(controlMatch[1]);
        const body = await readJsonBody(req);
        const result = await hub.controlSession(
          sessionId,
          body.action as SessionControlAction,
          typeof body.profileName === 'string' ? body.profileName : undefined,
        );
        sendJson(res, 200, result, originHeader);
        return;
      }

      const pickMatch = path.match(/^\/api\/sessions\/([^/]+)\/pick$/);
      if (method === 'POST' && pickMatch) {
        const sessionId = decodeURIComponent(pickMatch[1]);
        const body = await readJsonBody(req);
        const result = await hub.browser.inspectLayout({
          sessionId,
          x: Number(body.x),
          y: Number(body.y),
          crop: false,
          checkOverflow: false,
        });
        sendJson(res, 200, result, originHeader);
        return;
      }

      const configureMatch = path.match(/^\/api\/sessions\/([^/]+)\/configure$/);
      if (method === 'POST' && configureMatch) {
        const sessionId = decodeURIComponent(configureMatch[1]);
        const body = await readJsonBody(req);
        const result = await hub.browser.configureSession({
          sessionId,
          preset: body.preset as 'mobile' | 'tablet' | 'desktop' | undefined,
          viewport: body.viewport as { width: number; height: number } | undefined,
          lock: typeof body.lock === 'boolean' ? body.lock : undefined,
          colorScheme: body.colorScheme as 'light' | 'dark' | 'no-preference' | undefined,
          extraHeaders: body.extraHeaders as Record<string, string> | undefined,
          reload: typeof body.reload === 'boolean' ? body.reload : undefined,
        });
        sendJson(res, 200, result, originHeader);
        return;
      }

      const inputMatch = path.match(/^\/api\/sessions\/([^/]+)\/input$/);
      if (method === 'POST' && inputMatch) {
        const sessionId = decodeURIComponent(inputMatch[1]);
        const body = (await readJsonBody(req)) as unknown as InteractiveInputEvent;
        const result = await hub.handleInteractiveInput(sessionId, body, false);
        sendJson(res, 200, result, originHeader);
        return;
      }

      const clipCopyMatch = path.match(/^\/api\/sessions\/([^/]+)\/clipboard\/copy$/);
      if (method === 'POST' && clipCopyMatch) {
        const sessionId = decodeURIComponent(clipCopyMatch[1]);
        const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
        const result = await hub.browser.clipboardCopy(sessionId, { cut: Boolean(body.cut) });
        sendJson(res, 200, result, originHeader);
        return;
      }

      const clipPasteMatch = path.match(/^\/api\/sessions\/([^/]+)\/clipboard\/paste$/);
      if (method === 'POST' && clipPasteMatch) {
        const sessionId = decodeURIComponent(clipPasteMatch[1]);
        const body = await readJsonBody(req);
        const result = await hub.browser.clipboardPaste(sessionId, String(body.text ?? ''));
        sendJson(res, 200, result, originHeader);
        return;
      }

      if (method === 'POST' && path === '/api/policies') {
        const body = await readJsonBody(req);
        const result = await hub.managePolicy(
          body.action as 'trust_app' | 'untrust_app' | 'add_origin' | 'remove_origin',
          String(body.value ?? ''),
        );
        sendJson(res, 200, result, originHeader);
        return;
      }

      const reloadMatch = path.match(/^\/api\/sessions\/([^/]+)\/reload$/);
      if (method === 'POST' && reloadMatch) {
        const sessionId = decodeURIComponent(reloadMatch[1]);
        const result = await hub.browser.reload(sessionId);
        sendJson(res, 200, result, originHeader);
        return;
      }

      const handoffResolveMatch = path.match(/^\/api\/handoffs\/([^/]+)\/resolve$/);
      if (method === 'POST' && handoffResolveMatch) {
        const handoffId = decodeURIComponent(handoffResolveMatch[1]);
        const body = await readJsonBody(req);
        const result = await hub.resolveHandoff({
          handoffId,
          outcome: body.outcome === 'cancelled' ? 'cancelled' : 'completed',
          saveProfile: typeof body.saveProfile === 'string' ? body.saveProfile : undefined,
        });
        sendJson(res, 200, result, originHeader);
        return;
      }

      const approvalMatch = path.match(/^\/api\/approvals\/([^/]+)\/resolve$/);
      if (method === 'POST' && approvalMatch) {
        const approvalId = decodeURIComponent(approvalMatch[1]);
        const body = await readJsonBody(req);
        const result = await hub.resolveApproval(
          approvalId,
          body.decision as ApprovalDecision,
        );
        sendJson(res, 200, result, originHeader);
        return;
      }

      if (method === 'POST' && path === '/api/credentials') {
        const body = (await readJsonBody(req)) as unknown as SaveCredentialInput;
        const meta = await hub.saveCredential(body);
        sendJson(res, 200, { ok: true, credential: meta }, originHeader);
        return;
      }

      const credDeleteMatch = path.match(/^\/api\/credentials\/([^/]+)$/);
      if (method === 'DELETE' && credDeleteMatch) {
        const id = decodeURIComponent(credDeleteMatch[1]);
        const ok = await hub.vault.remove(id);
        sendJson(res, 200, { ok }, originHeader);
        return;
      }

      if (method === 'GET' && /^\/card\/session\/[^/]+$/.test(path)) {
        await serveHtmlFile(
          res,
          process.env.AGENT_DESK_CARD_HTML || defaultCardHtmlPath,
          hub.config,
          requiredToken,
        );
        return;
      }

      if (isHtmlRoute) {
        await serveHtmlFile(
          res,
          process.env.AGENT_DESK_UI_HTML || defaultUiHtmlPath,
          hub.config,
          requiredToken,
        );
        return;
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${path}` }, originHeader);
    } catch (err) {
      sendJson(
        res,
        500,
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        originHeader,
      );
    }
  });

  server.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url || '/', `http://${hub.config.host}:${hub.config.port}`);
      const wsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/ws$/);
      if (!wsMatch) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!isLoopbackHostHeader(req)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const cors = getAllowedCorsOrigin(req, hub.config);
      if (!cors.allowed) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (requiredToken) {
        const extracted = extractAuth(req, url);
        if (!tokensEqual(extracted.token, requiredToken)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        if (
          extracted.source === 'cookie' &&
          String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site'
        ) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      const sessionId = decodeURIComponent(wsMatch[1]);
      const namespace = url.searchParams.get('namespace') || undefined;
      const session = hub.sessions.get(sessionId);
      if (!session) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (namespace && session.namespace !== namespace) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const initialMode =
        url.searchParams.get('mode') === 'interactive' ? 'interactive' : 'preview';

      let detachViewer: () => void = () => {};
      let setMode: (next: 'preview' | 'interactive') => void = () => {};

      const ws = MiniWebSocket.upgrade(req, socket, head, {
        onMessage: (text) => {
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(text) as Record<string, unknown>;
          } catch {
            return;
          }
          if (msg.type === 'setMode') {
            const next = msg.mode === 'interactive' ? 'interactive' : 'preview';
            setMode(next);
            ws?.sendText(JSON.stringify({ type: 'mode', mode: next }));
            return;
          }
          if (msg.type === 'clipboard_copy') {
            const cut = Boolean(msg.cut);
            const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
            void hub.browser
              .clipboardCopy(sessionId, { cut })
              .then((res) => {
                ws?.sendText(JSON.stringify({ type: 'clipboard', text: res.text, cut, requestId }));
              })
              .catch(() => {
                ws?.sendText(JSON.stringify({ type: 'clipboard', text: '', cut, requestId }));
              });
            return;
          }
          if (typeof msg.type === 'string') {
            void hub
              .handleInteractiveInput(
                sessionId,
                msg as unknown as InteractiveInputEvent,
                true,
              )
              .catch(() => {});
          }
        },
        onClose: () => {
          detachViewer();
        },
      });
      if (!ws) return;

      // Send latest cached snapshot right away for zero blank-screen startup.
      const existing = hub.sessions.getSnapshot(sessionId);
      if (existing?.dataBase64) {
        ws.sendBinary(
          encodeBinaryFrame(
            existing.width,
            existing.height,
            existing.ts,
            Buffer.from(existing.dataBase64, 'base64'),
          ),
        );
      }

      if (session.kind === 'browser') {
        const viewer = hub.browser.attachBinaryViewer(sessionId, initialMode, (pkt) => {
          ws.sendBinary(encodeBinaryFrame(pkt.width, pkt.height, pkt.ts, pkt.bytes));
        });
        setMode = viewer.setMode;
        detachViewer = viewer.detach;
      } else {
        const unsub = hub.sessions.subscribe((ev) => {
          if (ev.type === 'snapshot' && ev.sessionId === sessionId && ev.frame.dataBase64) {
            ws.sendBinary(
              encodeBinaryFrame(
                ev.frame.width,
                ev.frame.height,
                ev.frame.ts,
                Buffer.from(ev.frame.dataBase64, 'base64'),
              ),
            );
          }
        });
        detachViewer = unsub;
      }

      ws.sendText(JSON.stringify({ type: 'ready', sessionId, kind: session.kind, mode: initialMode }));
    } catch {
      socket.destroy();
    }
  });

  return server;
}
