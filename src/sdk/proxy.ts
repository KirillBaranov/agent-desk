import { readFile } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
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
  /** Automatically spawn/upgrade the local daemon if unreachable (default: false). */
  ensureRunning?: boolean;
}

/**
 * Zero-dependency Node HTTP/SSE reverse proxy helper for custom harness backends
 * (e.g. KB Labs Studio server). Injects the local daemon's Bearer token server-side
 * so credentials never reach the browser, and streams SSE & binary JPEG frames with
 * zero buffering.
 *
 * Returns `true` if the request matched `prefix` and was handled, `false` otherwise.
 */
export function createAgentDeskProxy(
  options: AgentDeskProxyOptions = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const cfg = loadConfig();
  const targetBase = new URL((options.baseUrl ?? getDaemonBaseUrl(cfg)).replace(/\/$/, ''));
  const tokenPath = options.tokenPath ?? cfg.tokenPath;
  const prefix = (options.prefix ?? '/api/agent-desk').replace(/\/$/, '');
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

  return async (req, res) => {
    const rawUrl = req.url || '/';
    const parsed = new URL(rawUrl, 'http://localhost');
    if (parsed.pathname !== prefix && !parsed.pathname.startsWith(`${prefix}/`)) {
      return false;
    }

    if (daemon) {
      await daemon.ensureRunning().catch(() => {});
    }

    const restPath = parsed.pathname.slice(prefix.length) || '/';
    const mappedPath =
      restPath === '/health' || restPath === '/rpc/call'
        ? restPath
        : `/api${restPath.startsWith('/') ? restPath : `/${restPath}`}`;
    const targetPath = `${mappedPath}${parsed.search}`;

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
  };
}
