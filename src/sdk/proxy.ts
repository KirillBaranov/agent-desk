import { readFile } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import { DaemonClient } from '../mcp/daemon-client.js';
import { getDaemonBaseUrl, loadConfig } from '../shared/config.js';

export interface AgentDeskProxyOptions {
  /** Target Agent Desk daemon URL (default: http://127.0.0.1:47821). */
  baseUrl?: string;
  /** Path to daemon per-boot auth token (default: ~/.agent-desk/auth-token). */
  tokenPath?: string;
  /** Explicit token override (skips reading tokenPath). */
  authToken?: string;
  /** URL prefix mounted on your backend server (default: "/api/agent-desk"). */
  prefix?: string;
  /** Optional logical namespace enforced on proxied /state, /stream, and /ws routes. */
  namespace?: string;
  /** Automatically spawn/upgrade the local daemon if unreachable (default: false). */
  ensureRunning?: boolean;
}

export interface AgentDeskProxyHandler {
  (req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /** Proxy WebSocket upgrades (e.g. `<prefix>/sessions/:id/ws`) with server-side Bearer auth. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean>;
}

/**
 * Zero-dependency Node HTTP/SSE/WebSocket reverse proxy helper for custom harness backends
 * (e.g. KB Labs Studio server). Injects the local daemon's Bearer token server-side
 * so credentials never reach the browser, enforces optional logical `namespace` scoping,
 * and streams SSE, binary JPEG frames, and 60 FPS WebSockets with zero buffering.
 */
export function createAgentDeskProxy(
  options: AgentDeskProxyOptions = {},
): AgentDeskProxyHandler {
  const cfg = loadConfig();
  const targetBase = new URL((options.baseUrl ?? getDaemonBaseUrl(cfg)).replace(/\/$/, ''));
  const tokenPath = options.tokenPath ?? cfg.tokenPath;
  const prefix = (options.prefix ?? '/api/agent-desk').replace(/\/$/, '');
  const enforcedNs = options.namespace?.trim() || '';
  const daemon = options.ensureRunning ? new DaemonClient(cfg) : null;
  let cachedToken = options.authToken?.trim() || '';

  const readToken = async (force = false): Promise<string> => {
    if (options.authToken) return options.authToken.trim();
    if (cachedToken && !force) return cachedToken;
    try {
      cachedToken = (await readFile(tokenPath, 'utf8')).trim();
      return cachedToken;
    } catch {
      cachedToken = '';
      return '';
    }
  };

  const mapPathAndSearch = (parsed: URL): string => {
    const restPath = parsed.pathname.slice(prefix.length) || '/';
    const mappedPath =
      restPath === '/health' || restPath === '/rpc/call'
        ? restPath
        : `/api${restPath.startsWith('/') ? restPath : `/${restPath}`}`;
    const sp = new URLSearchParams(parsed.searchParams);
    if (enforcedNs) {
      sp.set('namespace', enforcedNs);
    }
    const qs = sp.toString();
    return `${mappedPath}${qs ? `?${qs}` : ''}`;
  };

  const forward = (
    req: IncomingMessage,
    res: ServerResponse,
    targetPath: string,
    token: string,
  ): Promise<number> =>
    new Promise((resolveStatus, rejectStatus) => {
      const transport = targetBase.protocol === 'https:' ? https : http;
      const outHeaders: http.OutgoingHttpHeaders = {
        ...req.headers,
        host: targetBase.host,
      };
      delete outHeaders.origin;
      delete outHeaders.referer;
      delete outHeaders.cookie;
      if (token) {
        outHeaders.authorization = `Bearer ${token}`;
      }

      const upstream = transport.request(
        {
          protocol: targetBase.protocol,
          hostname: targetBase.hostname,
          port: targetBase.port || (targetBase.protocol === 'https:' ? 443 : 80),
          method: req.method || 'GET',
          path: targetPath,
          headers: outHeaders,
        },
        (upRes) => {
          const status = upRes.statusCode ?? 502;
          if (status === 401 && !options.authToken) {
            upRes.resume();
            resolveStatus(401);
            return;
          }
          const respHeaders: http.OutgoingHttpHeaders = { ...upRes.headers };
          delete respHeaders['set-cookie'];
          delete respHeaders['access-control-allow-origin'];
          res.writeHead(status, respHeaders);
          upRes.pipe(res);
          upRes.on('end', () => resolveStatus(status));
        },
      );

      upstream.on('error', rejectStatus);
      req.on('aborted', () => upstream.destroy());
      res.on('close', () => {
        if (!res.writableEnded) upstream.destroy();
      });

      if (req.method === 'GET' || req.method === 'HEAD') {
        upstream.end();
      } else {
        req.pipe(upstream);
      }
    });

  const handler = (async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const rawUrl = req.url || '/';
    const parsed = new URL(rawUrl, 'http://localhost');
    if (parsed.pathname !== prefix && !parsed.pathname.startsWith(`${prefix}/`)) {
      return false;
    }

    if (daemon) {
      await daemon.ensureRunning().catch(() => {});
    }

    const targetPath = mapPathAndSearch(parsed);

    try {
      const token = await readToken(false);
      const status = await forward(req, res, targetPath, token);
      if (status === 401 && !options.authToken && !res.headersSent) {
        const fresh = await readToken(true);
        const retryStatus = await forward(req, res, targetPath, fresh);
        if (retryStatus === 401 && !res.headersSent) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Agent Desk token rejected' }));
        }
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }
    return true;
  }) as AgentDeskProxyHandler;

  handler.handleUpgrade = async (req, socket, head) => {
    const rawUrl = req.url || '/';
    const parsed = new URL(rawUrl, 'http://localhost');
    if (parsed.pathname !== prefix && !parsed.pathname.startsWith(`${prefix}/`)) {
      return false;
    }
    if (daemon) {
      await daemon.ensureRunning().catch(() => {});
    }

    const token = await readToken(false);
    const targetPath = mapPathAndSearch(parsed);
    const transport = targetBase.protocol === 'https:' ? https : http;
    const outHeaders: http.OutgoingHttpHeaders = {
      ...req.headers,
      host: targetBase.host,
    };
    delete outHeaders.origin;
    delete outHeaders.referer;
    delete outHeaders.cookie;
    if (token) {
      outHeaders.authorization = `Bearer ${token}`;
    }

    const upstreamReq = transport.request({
      protocol: targetBase.protocol,
      hostname: targetBase.hostname,
      port: targetBase.port || (targetBase.protocol === 'https:' ? 443 : 80),
      method: 'GET',
      path: targetPath,
      headers: outHeaders,
    });

    upstreamReq.on('upgrade', (upRes, upSocket, upHead) => {
      const lines = [
        `HTTP/1.1 ${upRes.statusCode ?? 101} ${upRes.statusMessage ?? 'Switching Protocols'}`,
      ];
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) lines.push(`${k}: ${item}`);
        } else {
          lines.push(`${k}: ${v}`);
        }
      }
      lines.push('', '');
      socket.write(lines.join('\r\n'));
      if (upHead && upHead.byteLength > 0) socket.write(upHead);
      if (head && head.byteLength > 0) upSocket.write(head);
      upSocket.pipe(socket);
      socket.pipe(upSocket);
      upSocket.on('error', () => socket.destroy());
      socket.on('error', () => upSocket.destroy());
    });

    upstreamReq.on('response', (upRes) => {
      socket.write(
        `HTTP/1.1 ${upRes.statusCode ?? 502} ${upRes.statusMessage ?? 'Bad Gateway'}\r\nConnection: close\r\n\r\n`,
      );
      socket.destroy();
    });

    upstreamReq.on('error', () => {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      socket.destroy();
    });

    upstreamReq.end();
    return true;
  };

  return handler;
}
