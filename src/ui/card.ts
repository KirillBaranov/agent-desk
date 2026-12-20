import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import type { ObserverStatePayload, SessionInfo, SnapshotFrame } from '../shared/types.js';

const urlParams = new URLSearchParams(window.location.search);
const pathMatch = window.location.pathname.match(/^\/card\/session\/([^/]+)$/);
let pinnedSessionId: string | null = pathMatch ? decodeURIComponent(pathMatch[1]) : urlParams.get('sessionId');
let mode: 'mcp' | 'web' = window.parent !== window && urlParams.get('mode') !== 'web' ? 'mcp' : 'web';
let mcpApp: App | null = null;
let fallbackBaseUrl = 'http://127.0.0.1:47821';
let authToken =
  document.querySelector('meta[name="agent-desk-token"]')?.getAttribute('content')?.trim() ||
  urlParams.get('token')?.trim() ||
  '';

const BROWSER_ICON =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M2 5.5h12"/><path d="M7.2 8.2l3.8 1.5-1.6.7-.7 1.6-1.5-3.8Z"/></svg>';
const DESKTOP_ICON =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="8.5" rx="1.8"/><path d="M5.5 13.5h5M8 11v2.5"/></svg>';
const CHEVRON_ICON =
  '<svg class="chevron" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5l4.5 4.5L6 12.5"/></svg>';
const PLACEHOLDER_ICON =
  '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="14" rx="2.5"/><path d="M3 8.5h18"/></svg>';

function shortHost(raw?: string): string {
  if (!raw || raw === 'about:blank') return '';
  try {
    return new URL(raw).host;
  } catch {
    return raw.slice(0, 32);
  }
}

async function openSession(sessionId: string): Promise<void> {
  const tokenParam = authToken ? `&token=${encodeURIComponent(authToken)}` : '';
  const fullUrl = `${fallbackBaseUrl}/s/${encodeURIComponent(sessionId)}?mode=web${tokenParam}`;
  const embedUrl = `${fallbackBaseUrl}/embed/session/${encodeURIComponent(sessionId)}?mode=web&chrome=minimal${tokenParam}`;

  if (mode === 'mcp' && mcpApp) {
    try {
      const res = await mcpApp.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'browserView', uri: fullUrl },
        },
        z.object({ isError: z.boolean().optional() }).passthrough(),
      );
      if (!res?.isError) return;
    } catch {
      // Fallback to external link.
    }
    try {
      await mcpApp.openLink({ url: fullUrl });
    } catch {
      // Ignore if host lacks openLinks.
    }
    return;
  }

  window.parent.postMessage(
    {
      source: 'agent-desk',
      type: 'open_session',
      payload: { sessionId, embedUrl, fullUrl },
    },
    '*',
  );
}

function buildCardEl(
  session: SessionInfo,
  frame: SnapshotFrame | null | undefined,
  needsAction: boolean,
): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.className = 'card';
  btn.type = 'button';
  btn.title = 'Open live Agent Desk preview';
  btn.onclick = () => void openSession(session.id);

  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  if (frame?.dataBase64) {
    const img = document.createElement('img');
    img.src = `data:${frame.mimeType};base64,${frame.dataBase64}`;
    img.alt = session.label;
    thumb.appendChild(img);
  } else {
    thumb.innerHTML = PLACEHOLDER_ICON;
  }

  const body = document.createElement('div');
  body.className = 'body';

  const titleRow = document.createElement('div');
  titleRow.className = 'title-row';
  const title = document.createElement('span');
  title.className = 'title';
  title.textContent = session.pageTitle || session.label;
  titleRow.appendChild(title);
  if (needsAction) {
    const pill = document.createElement('span');
    pill.className = 'pill';
    pill.textContent = 'Action needed';
    titleRow.appendChild(pill);
  }

  const sub = document.createElement('div');
  sub.className = 'subtitle';
  const iconWrap = document.createElement('span');
  iconWrap.style.display = 'inline-flex';
  iconWrap.innerHTML = session.kind === 'browser' ? BROWSER_ICON : DESKTOP_ICON;
  const subText = document.createElement('span');
  subText.textContent =
    session.kind === 'browser'
      ? `In-app browser${shortHost(session.currentUrl) ? ` · ${shortHost(session.currentUrl)}` : ''}`
      : `Desktop${session.targetApp ? ` · ${session.targetApp}` : ''}`;
  sub.append(iconWrap, subText);

  body.append(titleRow, sub);

  const chev = document.createElement('span');
  chev.style.display = 'inline-flex';
  chev.innerHTML = CHEVRON_ICON;

  btn.append(thumb, body, chev);
  return btn;
}

function renderList(state: ObserverStatePayload): void {
  const listEl = document.getElementById('list');
  if (!listEl) return;
  listEl.textContent = '';

  const sessions = pinnedSessionId
    ? state.sessions.filter((s) => s.id === pinnedSessionId)
    : state.sessions;

  if (sessions.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = pinnedSessionId ? 'Session closed' : 'No active Agent Desk sessions';
    listEl.appendChild(empty);
    return;
  }

  const handoffs = state.handoffs ?? [];
  for (const s of sessions) {
    const needsAction =
      handoffs.some((h) => h.sessionId === s.id) ||
      state.approvals.some((a) => a.sessionId === s.id);
    const frame =
      state.sessionThumbnails?.[s.id] ??
      (state.selectedSessionId === s.id ? state.snapshot : null);
    listEl.appendChild(buildCardEl(s, frame, needsAction));
  }
}

async function refresh(): Promise<void> {
  try {
    const wantAll = !pinnedSessionId;
    if (mode === 'mcp' && mcpApp) {
      const res = await mcpApp.callServerTool({
        name: 'observer_get_state',
        arguments: {
          ...(pinnedSessionId ? { sessionId: pinnedSessionId } : {}),
          ...(wantAll ? { includeAllThumbnails: true } : {}),
        },
      });
      const st = (res as { structuredContent?: ObserverStatePayload }).structuredContent;
      if (!st) return;
      fallbackBaseUrl = `http://127.0.0.1:${st.daemon.port}`;
      if (st.daemon.authToken) authToken = st.daemon.authToken;
      renderList(st);
      return;
    }

    const qs = new URLSearchParams();
    if (pinnedSessionId) qs.set('sessionId', pinnedSessionId);
    if (wantAll) qs.set('thumbs', '1');
    const resp = await fetch(`/api/state?${qs.toString()}`, {
      cache: 'no-store',
      headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
    });
    if (!resp.ok) return;
    const st = (await resp.json()) as ObserverStatePayload;
    fallbackBaseUrl = window.location.origin;
    renderList(st);
  } catch {
    // Keep last state.
  }
}

async function boot(): Promise<void> {
  if (mode === 'mcp') {
    mcpApp = new App({ name: 'Agent Desk Card', version: '0.2.0' }, {});
    mcpApp.ontoolinput = () => {
      // Wait for result / refresh.
    };
    mcpApp.ontoolresult = (result) => {
      const sc = result.structuredContent as {
        sessionId?: string;
        handoff?: { sessionId?: string };
        previewUrl?: string;
      } | undefined;
      if (sc?.handoff?.sessionId) {
        pinnedSessionId = sc.handoff.sessionId;
      } else if (sc?.sessionId) {
        pinnedSessionId = sc.sessionId;
      }
      if (sc?.previewUrl) {
        try {
          fallbackBaseUrl = new URL(sc.previewUrl).origin;
        } catch {
          // Ignore.
        }
      }
      void refresh();
    };
    mcpApp.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    try {
      await mcpApp.connect();
      const ctx = mcpApp.getHostContext();
      if (ctx?.theme) applyDocumentTheme(ctx.theme);
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
      await refresh();
      window.setInterval(() => void refresh(), 2500);
      return;
    } catch {
      mode = 'web';
      mcpApp = null;
    }
  }

  await refresh();
  window.setInterval(() => void refresh(), 2500);
}

void boot();
