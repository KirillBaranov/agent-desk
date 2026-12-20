import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  classifyKeyboardShortcut,
  writeTextToSystemClipboard,
} from '../sdk/viewport.js';
import type {
  ActionLogEntry,
  ApprovalDecision,
  DevicePreset,
  HandoffRequest,
  InteractiveInputEvent,
  LayoutAuditResult,
  ObserverStatePayload,
  SessionControlAction,
  SnapshotFrame,
} from '../shared/types.js';

type TransportMode = 'mcp' | 'web';

const urlParams = new URLSearchParams(window.location.search);
const embedMatch = window.location.pathname.match(/^\/(?:embed\/session|s)\/([^/]+)$/);
const initialPathSessionId = embedMatch ? decodeURIComponent(embedMatch[1]) : urlParams.get('sessionId');
const forcedMode = urlParams.get('mode');
const minimalChrome = urlParams.get('chrome') === 'minimal';
const isEmbeddedMcp = window.parent !== window && forcedMode !== 'web';
const webAuthToken =
  document.querySelector('meta[name="agent-desk-token"]')?.getAttribute('content')?.trim() ||
  urlParams.get('token')?.trim() ||
  '';

function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (webAuthToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${webAuthToken}`);
  }
  return fetch(input, { ...init, headers });
}

if (minimalChrome) {
  document.body.classList.add('chrome-minimal');
}

let mode: TransportMode = isEmbeddedMcp ? 'mcp' : 'web';
let mcpApp: App | null = null;
let selectedSessionId: string | null = initialPathSessionId;
let currentState: ObserverStatePayload | null = null;
let pollTimer: number | null = null;
let fastFrameTimer: number | null = null;
let pinMode = false;
let fitMode = true;
let fitModeSessionId: string | null = null;
let resizeTimer: number | null = null;
let lastFitW = 0;
let lastFitH = 0;
let viewportFocused = false;
let menuOpen = false;
let activeSheet: 'activity' | 'vault' | null = null;
let pendingTextBuffer = '';
let pendingTextTimer: number | null = null;
let lastPasteEventTs = 0;
let pasteFallbackTimer: number | null = null;
let lastWheelTs = 0;
let wheelAccX = 0;
let wheelAccY = 0;
let wheelLastCoords: { x: number; y: number } | null = null;
let wheelRafId: number | null = null;
let pendingMoveCoords: { x: number; y: number } | null = null;
let moveRafId: number | null = null;
let refreshDebounceTimer: number | null = null;
let refreshInFlight = false;
let refreshQueued = false;
let toastTimer: number | null = null;
let lastPinnedText: string | null = null;
let lastPinnedLabel: string | null = null;
let liveWs: WebSocket | null = null;
let liveWsReady = false;
let liveWsSessionId: string | null = null;
let liveWsMode: 'preview' | 'interactive' = 'preview';
let liveWsIdleTimer: number | null = null;
let liveCanvasActive = false;
let liveFrameWidth = 1280;
let liveFrameHeight = 800;
let liveDecoding = false;
let livePendingFrame: { blob: Blob; w: number; h: number } | null = null;
let liveReadyBitmap: { bitmap: ImageBitmap; w: number; h: number } | null = null;
let livePaintRafId: number | null = null;
let lastCanvasBgKey = '';
let lastCanvasDrawRect: { ox: number; oy: number; drawW: number; drawH: number; cssW: number; cssH: number } | null = null;

function resetLiveCanvasState(): void {
  liveCanvasActive = false;
  livePendingFrame = null;
  lastCanvasBgKey = '';
  lastCanvasDrawRect = null;
  if (liveReadyBitmap) {
    liveReadyBitmap.bitmap.close();
    liveReadyBitmap = null;
  }
  if (livePaintRafId !== null) {
    window.cancelAnimationFrame(livePaintRafId);
    livePaintRafId = null;
  }
  const canvas = document.getElementById('snapshot-canvas') as HTMLCanvasElement | null;
  if (canvas) canvas.classList.add('hidden');
}

function paintReadyBitmap(): void {
  livePaintRafId = null;
  const entry = liveReadyBitmap;
  liveReadyBitmap = null;
  if (!entry) return;
  const { bitmap, w, h } = entry;

  if (!liveWsReady) {
    bitmap.close();
    return;
  }

  const canvas = document.getElementById('snapshot-canvas') as HTMLCanvasElement | null;
  const ctx = canvas?.getContext('2d', { alpha: false });
  if (!canvas || !ctx) {
    bitmap.close();
    return;
  }

  const wasHidden = canvas.classList.contains('hidden');
  if (wasHidden) {
    canvas.classList.remove('hidden');
  }

  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const rect = canvas.getBoundingClientRect();
  let targetW: number;
  let targetH: number;
  let cssW: number;
  let cssH: number;

  if (fitMode && rect.width > 0 && rect.height > 0) {
    cssW = Math.max(1, Math.round(rect.width));
    cssH = Math.max(1, Math.round(rect.height));
    targetW = Math.round(cssW * dpr);
    targetH = Math.round(cssH * dpr);
  } else {
    targetW = Math.max(1, bitmap.width);
    targetH = Math.max(1, bitmap.height);
    cssW = Math.max(1, rect.width || w);
    cssH = Math.max(1, rect.height || h);
  }

  const sizeChanged = canvas.width !== targetW || canvas.height !== targetH;
  if (sizeChanged) {
    canvas.width = targetW;
    canvas.height = targetH;
    lastCanvasBgKey = '';
  }

  const srcRatio = bitmap.width / Math.max(1, bitmap.height);
  const dstRatio = targetW / Math.max(1, targetH);
  let drawW = targetW;
  let drawH = targetH;
  let ox = 0;
  let oy = 0;

  if (fitMode) {
    // Match object-fit: cover; object-position: top left
    if (srcRatio > dstRatio) {
      drawW = targetH * srcRatio;
    } else {
      drawH = targetW / srcRatio;
    }
    ctx.drawImage(bitmap, 0, 0, drawW, drawH);
    lastCanvasDrawRect = {
      ox: 0,
      oy: 0,
      drawW: cssW * (drawW / targetW),
      drawH: cssH * (drawH / targetH),
      cssW,
      cssH,
    };
  } else {
    if (srcRatio > dstRatio) {
      drawH = targetW / srcRatio;
      oy = (targetH - drawH) / 2;
    } else {
      drawW = targetH * srcRatio;
      ox = (targetW - drawW) / 2;
    }
    const letterboxed = ox > 0.5 || oy > 0.5;
    if (letterboxed) {
      const bgKey = `${targetW}x${targetH}:${Math.round(ox)}:${Math.round(oy)}:${Math.round(drawW)}:${Math.round(drawH)}`;
      if (bgKey !== lastCanvasBgKey) {
        ctx.fillStyle = '#0d1117';
        ctx.fillRect(0, 0, targetW, targetH);
        lastCanvasBgKey = bgKey;
      }
    }
    ctx.drawImage(bitmap, ox, oy, drawW, drawH);
    lastCanvasDrawRect = {
      ox: cssW * (ox / targetW),
      oy: cssH * (oy / targetH),
      drawW: cssW * (drawW / targetW),
      drawH: cssH * (drawH / targetH),
      cssW,
      cssH,
    };
  }

  bitmap.close();
  liveFrameWidth = w;
  liveFrameHeight = h;

  if (!liveCanvasActive) {
    liveCanvasActive = true;
    el<HTMLImageElement>('snapshot-img').classList.add('hidden');
    el<HTMLElement>('no-snapshot').classList.add('hidden');
  }
}

function queueLiveCanvasFrame(blob: Blob, w: number, h: number): void {
  if (typeof createImageBitmap !== 'function') return;
  if (liveDecoding) {
    livePendingFrame = { blob, w, h };
    return;
  }
  liveDecoding = true;
  createImageBitmap(blob)
    .then((bitmap) => {
      if (!liveWsReady) {
        bitmap.close();
        return;
      }
      if (liveReadyBitmap) {
        liveReadyBitmap.bitmap.close();
      }
      liveReadyBitmap = { bitmap, w, h };
      if (livePaintRafId === null) {
        livePaintRafId = window.requestAnimationFrame(paintReadyBitmap);
      }
    })
    .catch(() => {
      // Ignore corrupt/truncated transient frame.
    })
    .finally(() => {
      liveDecoding = false;
      if (livePendingFrame) {
        const latest = livePendingFrame;
        livePendingFrame = null;
        queueLiveCanvasFrame(latest.blob, latest.w, latest.h);
      }
    });
}

function setLiveWsMode(next: 'preview' | 'interactive'): void {
  if (next === 'interactive') {
    if (liveWsIdleTimer !== null) window.clearTimeout(liveWsIdleTimer);
    liveWsIdleTimer = window.setTimeout(() => setLiveWsMode('preview'), 5000);
  } else if (liveWsIdleTimer !== null) {
    window.clearTimeout(liveWsIdleTimer);
    liveWsIdleTimer = null;
  }
  if (liveWsMode === next) return;
  liveWsMode = next;
  if (liveWs && liveWs.readyState === WebSocket.OPEN) {
    liveWs.send(JSON.stringify({ type: 'setMode', mode: next }));
  }
}

function connectLiveWs(sessionId: string | null): void {
  if (mode !== 'web' || !sessionId || typeof WebSocket === 'undefined') return;
  if (liveWsSessionId === sessionId && liveWs && liveWs.readyState <= WebSocket.OPEN) return;
  liveWs?.close();
  liveWs = null;
  liveWsReady = false;
  resetLiveCanvasState();
  liveWsSessionId = sessionId;
  liveWsMode = 'preview';

  const active = currentState?.sessions.find((s) => s.id === sessionId);
  if (!active || active.kind !== 'browser') return;

  const wsBase = window.location.origin.replace(/^http/i, 'ws');
  const qs = webAuthToken ? `&token=${encodeURIComponent(webAuthToken)}` : '';
  const sock = new WebSocket(`${wsBase}/api/sessions/${encodeURIComponent(sessionId)}/ws?mode=preview${qs}`);
  sock.binaryType = 'arraybuffer';
  liveWs = sock;

  sock.onopen = () => {
    if (liveWs !== sock) return;
    liveWsReady = true;
  };
  sock.onmessage = (ev) => {
    if (liveWs !== sock) return;
    if (typeof ev.data === 'string') {
      try {
        const msg = JSON.parse(ev.data) as { type?: string; text?: string; cut?: boolean };
        if (msg.type === 'clipboard' && typeof msg.text === 'string' && msg.text.length > 0) {
          const clipText = msg.text;
          const isCut = Boolean(msg.cut);
          void writeTextToSystemClipboard(clipText).then(() => {
            showToast(isCut ? 'Cut to clipboard' : 'Copied to clipboard', 1200);
          });
        }
      } catch {
        // Ignore malformed control frame.
      }
      return;
    }
    if (ev.data instanceof ArrayBuffer && ev.data.byteLength > 8) {
      const view = new DataView(ev.data);
      const w = view.getUint16(0, false) || liveFrameWidth;
      const h = view.getUint16(2, false) || liveFrameHeight;
      const blob = new Blob([ev.data.slice(8)], { type: 'image/jpeg' });
      queueLiveCanvasFrame(blob, w, h);
    }
  };
  sock.onclose = () => {
    if (liveWs !== sock) return;
    liveWsReady = false;
    resetLiveCanvasState();
  };
  sock.onerror = () => {
    if (liveWs !== sock) return;
    liveWsReady = false;
    resetLiveCanvasState();
  };
}

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing #${id}`);
  return node as T;
}

function showToast(msg: string, ms = 1800): void {
  const toast = el<HTMLElement>('toast');
  toast.textContent = msg;
  toast.classList.remove('hidden');
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.classList.add('hidden');
  }, ms);
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function shortUrl(raw?: string): string {
  if (!raw || raw === 'about:blank') return 'about:blank';
  try {
    const u = new URL(raw);
    return `${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return raw;
  }
}

function safeOriginFromUrl(raw?: string): string {
  if (!raw || raw === 'about:blank') return 'http://localhost:3000';
  try {
    return new URL(raw).origin;
  } catch {
    return 'http://localhost:3000';
  }
}

function notifyParentHost(type: string, payload: unknown): void {
  if (mode === 'web' && window.parent !== window) {
    try {
      window.parent.postMessage({ source: 'agent-desk', type, payload }, '*');
    } catch {
      // Ignore cross-origin errors.
    }
  }
}

function setMenuOpen(next: boolean): void {
  menuOpen = next;
  el<HTMLElement>('popover-menu').classList.toggle('hidden', !menuOpen);
}

function setSheet(next: 'activity' | 'vault' | null): void {
  activeSheet = next;
  setMenuOpen(false);
  el<HTMLElement>('sheet-backdrop').classList.toggle('hidden', !next);
  el<HTMLElement>('sheet-activity').classList.toggle('hidden', next !== 'activity');
  el<HTMLElement>('sheet-vault').classList.toggle('hidden', next !== 'vault');
  el<HTMLElement>('sheet-title').textContent = next === 'vault' ? 'Vault & Policies' : 'Activity';
}

async function callObserverGetState(sessionId?: string | null): Promise<ObserverStatePayload> {
  if (mode === 'mcp' && mcpApp) {
    const res = await mcpApp.callServerTool({
      name: 'observer_get_state',
      arguments: sessionId ? { sessionId } : {},
    });
    const structured = (res as { structuredContent?: ObserverStatePayload }).structuredContent;
    if (structured) return structured;
    const text = (res.content ?? []).find((c) => c.type === 'text' && 'text' in c) as
      | { text: string }
      | undefined;
    if (text) return JSON.parse(text.text) as ObserverStatePayload;
    throw new Error('Empty observer_get_state response');
  }
  const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const resp = await apiFetch(`/api/state${qs}`, { cache: 'no-store' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return (await resp.json()) as ObserverStatePayload;
}

async function callSessionControl(
  sessionId: string,
  action: SessionControlAction,
  profileName?: string,
): Promise<void> {
  if (mode === 'mcp' && mcpApp) {
    await mcpApp.callServerTool({
      name: 'observer_session_control',
      arguments: { sessionId, action, ...(profileName ? { profileName } : {}) },
    });
  } else {
    await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, profileName }),
    });
  }
  if (action === 'save_profile') showToast(`Saved "${profileName || 'dev'}" profile`);
  if (action === 'finish_live_window') showToast('Cookies synced');
  await refreshState();
}

async function callReloadPage(sessionId: string): Promise<void> {
  if (mode === 'mcp' && mcpApp) {
    const res = await mcpApp.callServerTool({
      name: 'observer_reload_page',
      arguments: { sessionId },
    });
    const sc = (res as { structuredContent?: { snapshot?: SnapshotFrame | null } }).structuredContent;
    if (sc?.snapshot) renderSnapshot(sc.snapshot);
  } else {
    const resp = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/reload`, { method: 'POST' });
    const data = (await resp.json()) as { snapshot?: SnapshotFrame | null };
    if (data.snapshot) renderSnapshot(data.snapshot);
  }
  showToast('Reloaded');
}

async function callResolveHandoff(
  handoff: HandoffRequest,
  outcome: 'completed' | 'cancelled',
  saveProfile?: string,
): Promise<void> {
  let urlAfter = '';
  if (mode === 'mcp' && mcpApp) {
    const res = await mcpApp.callServerTool({
      name: 'observer_resolve_handoff',
      arguments: { handoffId: handoff.id, outcome, ...(saveProfile ? { saveProfile } : {}) },
    });
    const sc = (res as { structuredContent?: { url?: string } }).structuredContent;
    urlAfter = sc?.url || '';
  } else {
    const resp = await apiFetch(`/api/handoffs/${encodeURIComponent(handoff.id)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outcome, saveProfile }),
    });
    const data = (await resp.json()) as { url?: string };
    urlAfter = data.url || '';
  }

  const savedNote = saveProfile ? ` (saved profile "${saveProfile}")` : '';
  if (outcome === 'completed') {
    showToast(`Continuing agent${savedNote}`);
    if (!handoff.blocking && mode === 'mcp' && mcpApp?.getHostCapabilities()?.message) {
      await mcpApp
        .sendMessage({
          role: 'user',
          content: [
            {
              type: 'text',
              text: `Done in Agent Desk (${handoff.title}) — current page: ${urlAfter || 'active session'}${savedNote}. Please continue.`,
            },
          ],
        })
        .catch(() => {});
    }
    notifyParentHost('handoff_completed', {
      handoffId: handoff.id,
      sessionId: handoff.sessionId,
      outcome,
      url: urlAfter,
      savedProfile: saveProfile || null,
    });
  } else {
    showToast('Cancelled');
    notifyParentHost('handoff_completed', {
      handoffId: handoff.id,
      sessionId: handoff.sessionId,
      outcome,
    });
  }
  await refreshState();
}

async function callResolveApproval(approvalId: string, decision: ApprovalDecision): Promise<void> {
  if (mode === 'mcp' && mcpApp) {
    await mcpApp.callServerTool({
      name: 'observer_resolve_approval',
      arguments: { approvalId, decision },
    });
  } else {
    await apiFetch(`/api/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    });
  }
  await refreshState();
}

async function callSetViewport(
  sessionId: string,
  preset?: DevicePreset,
  viewport?: { width: number; height: number },
  lock?: boolean,
): Promise<void> {
  const payload: Record<string, unknown> = { sessionId };
  if (preset) payload.preset = preset;
  if (viewport) payload.viewport = viewport;
  if (lock !== undefined) payload.lock = lock;

  if (mode === 'mcp' && mcpApp) {
    await mcpApp.callServerTool({ name: 'observer_set_viewport', arguments: payload });
  } else {
    await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/configure`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset, viewport, lock }),
    });
  }
  if (preset) {
    setMenuOpen(false);
    showToast(`Viewport: ${preset}`);
  }
  await refreshState();
}

function scheduleAutoFit(): void {
  if (!fitMode || !selectedSessionId) return;
  const active = currentState?.sessions.find((s) => s.id === selectedSessionId);
  if (!active || active.kind !== 'browser' || active.liveWindowOpen) return;

  const vp = el<HTMLElement>('viewport');
  const rect = vp.getBoundingClientRect();
  const targetW = Math.max(280, Math.min(2560, Math.round(rect.width)));
  const targetH = Math.max(220, Math.min(2160, Math.round(rect.height)));
  if (rect.width < 100 || rect.height < 100) return;

  const curW = active.viewport?.width ?? 0;
  const curH = active.viewport?.height ?? 0;
  if (
    Math.abs(targetW - curW) <= 8 &&
    Math.abs(targetH - curH) <= 8
  ) {
    lastFitW = curW;
    lastFitH = curH;
    return;
  }
  if (Math.abs(targetW - lastFitW) <= 8 && Math.abs(targetH - lastFitH) <= 8) {
    return;
  }

  if (resizeTimer !== null) window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    lastFitW = targetW;
    lastFitH = targetH;
    if (selectedSessionId && fitMode) {
      void callSetViewport(
        selectedSessionId,
        undefined,
        { width: targetW, height: targetH },
        false,
      ).catch(() => {});
    }
  }, 220);
}

async function callPickElement(sessionId: string, x: number, y: number): Promise<LayoutAuditResult> {
  if (mode === 'mcp' && mcpApp) {
    const res = await mcpApp.callServerTool({ name: 'observer_pick_element', arguments: { sessionId, x, y } });
    const structured = (res as { structuredContent?: LayoutAuditResult }).structuredContent;
    if (structured) return structured;
    throw new Error('Empty observer_pick_element response');
  }
  const resp = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/pick`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ x, y }),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return (await resp.json()) as LayoutAuditResult;
}

async function callInteractiveInput(
  sessionId: string,
  event: InteractiveInputEvent,
): Promise<SnapshotFrame | null> {
  if (mode === 'web' && liveWs && liveWsReady && liveWs.readyState === WebSocket.OPEN) {
    setLiveWsMode('interactive');
    liveWs.send(JSON.stringify(event));
    return null;
  }
  if (mode === 'mcp' && mcpApp) {
    const res = await mcpApp.callServerTool({
      name: 'observer_interactive_input',
      arguments: { sessionId, ...event },
    });
    const sc = (res as { structuredContent?: { snapshot?: SnapshotFrame | null } }).structuredContent;
    return sc?.snapshot ?? null;
  }
  const resp = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/input`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(event),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = (await resp.json()) as { snapshot?: SnapshotFrame | null };
  return data.snapshot ?? null;
}

async function callFastFrame(sessionId: string): Promise<void> {
  if (mode !== 'mcp' || !mcpApp) return;
  try {
    const res = await mcpApp.callServerTool({ name: 'observer_get_frame', arguments: { sessionId } });
    const sc = (res as { structuredContent?: { url?: string; snapshot?: SnapshotFrame | null } }).structuredContent;
    if (sc?.snapshot) renderSnapshot(sc.snapshot);
    if (sc?.url) el<HTMLElement>('header-subtitle').textContent = shortUrl(sc.url);
  } catch {
    // Ignore transient poll error.
  }
}

async function callDeleteCredential(id: string): Promise<void> {
  if (mode === 'mcp' && mcpApp) {
    await mcpApp.callServerTool({ name: 'observer_delete_credential', arguments: { id } });
  } else {
    await apiFetch(`/api/credentials/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }
  showToast('Removed');
  await refreshState();
}

async function callManagePolicy(
  action: 'trust_app' | 'untrust_app' | 'add_origin' | 'remove_origin',
  value: string,
): Promise<void> {
  if (mode === 'mcp' && mcpApp) {
    await mcpApp.callServerTool({ name: 'observer_manage_policy', arguments: { action, value } });
  } else {
    await apiFetch('/api/policies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, value }),
    });
  }
  await refreshState();
}

async function callSaveCredential(payload: {
  origin: string;
  label: string;
  username: string;
  password: string;
  autoApprove: boolean;
}): Promise<void> {
  if (mode === 'mcp' && mcpApp) {
    await mcpApp.callServerTool({ name: 'observer_save_dev_credential', arguments: payload });
  } else {
    const resp = await apiFetch('/api/credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  }
  await refreshState();
}

function showRipple(clientX: number, clientY: number): void {
  const vpRect = el<HTMLElement>('viewport').getBoundingClientRect();
  const ripple = el<HTMLElement>('ripple');
  ripple.classList.add('hidden');
  void ripple.offsetWidth;
  ripple.style.left = `${clientX - vpRect.left}px`;
  ripple.style.top = `${clientY - vpRect.top}px`;
  ripple.classList.remove('hidden');
}

function mapSurfaceCoords(
  surface: HTMLElement,
  ev: MouseEvent,
  viewportW: number,
  viewportH: number,
): { x: number; y: number } | null {
  const rect = surface.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;

  let drawW = rect.width;
  let drawH = rect.height;
  let offsetX = 0;
  let offsetY = 0;

  if (surface instanceof HTMLCanvasElement && lastCanvasDrawRect) {
    drawW = lastCanvasDrawRect.drawW;
    drawH = lastCanvasDrawRect.drawH;
    offsetX = lastCanvasDrawRect.ox;
    offsetY = lastCanvasDrawRect.oy;
  } else {
    const natW = surface instanceof HTMLImageElement ? surface.naturalWidth || viewportW : viewportW;
    const natH = surface instanceof HTMLImageElement ? surface.naturalHeight || viewportH : viewportH;
    if (natW <= 0 || natH <= 0) return null;
    const srcRatio = natW / natH;
    const boxRatio = rect.width / rect.height;
    if (fitMode) {
      if (srcRatio > boxRatio) {
        drawW = rect.height * srcRatio;
      } else {
        drawH = rect.width / srcRatio;
      }
    } else if (srcRatio > boxRatio) {
      drawH = rect.width / srcRatio;
      offsetY = (rect.height - drawH) / 2;
    } else {
      drawW = rect.height * srcRatio;
      offsetX = (rect.width - drawW) / 2;
    }
  }

  const relX = (ev.clientX - rect.left - offsetX) / Math.max(1, drawW);
  const relY = (ev.clientY - rect.top - offsetY) / Math.max(1, drawH);
  if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return null;
  return {
    x: Math.round(relX * viewportW),
    y: Math.round(relY * viewportH),
  };
}

async function flushTextBuffer(): Promise<void> {
  if (pendingTextTimer !== null) {
    window.clearTimeout(pendingTextTimer);
    pendingTextTimer = null;
  }
  if (!pendingTextBuffer || !selectedSessionId) return;
  const text = pendingTextBuffer;
  pendingTextBuffer = '';
  try {
    const frame = await callInteractiveInput(selectedSessionId, { type: 'insertText', text });
    if (frame) renderSnapshot(frame);
  } catch {
    // Ignore transient input error.
  }
}

function queueInsertText(text: string): void {
  pendingTextBuffer += text;
  if (pendingTextTimer !== null) window.clearTimeout(pendingTextTimer);
  pendingTextTimer = window.setTimeout(() => void flushTextBuffer(), 45);
}

async function triggerClipboardCopy(sessionId: string, cut: boolean): Promise<void> {
  await flushTextBuffer();
  if (mode === 'web' && liveWs && liveWsReady && liveWs.readyState === WebSocket.OPEN) {
    setLiveWsMode('interactive');
    liveWs.send(JSON.stringify({ type: 'clipboard_copy', cut }));
    return;
  }
  if (mode === 'web') {
    const resp = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/clipboard/copy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cut }),
    });
    if (!resp.ok) return;
    const data = (await resp.json()) as { text?: string };
    if (data.text) {
      await writeTextToSystemClipboard(data.text);
      showToast(cut ? 'Cut to clipboard' : 'Copied to clipboard', 1200);
    }
    return;
  }
  // MCP fallback: trigger Copy/Cut shortcut directly inside headless page.
  await callInteractiveInput(sessionId, { type: 'key', key: cut ? 'Meta+x' : 'Meta+c' });
}

function showPinnedBar(audit: LayoutAuditResult): void {
  const bar = el<HTMLElement>('pinned-bar');
  if (!audit.target) {
    bar.classList.add('hidden');
    return;
  }
  const t = audit.target;
  const overflowNote = t.overflowRightPx > 0 ? ` · +${t.overflowRightPx}px overflow` : '';
  el<HTMLElement>('pinned-selector').textContent = `${t.selector} (${t.rect.width}×${t.rect.height})${overflowNote}`;
  const cs = t.computedStyles;
  el<HTMLElement>('pinned-meta').textContent = ['display', 'position', 'flexWrap', 'overflowX', 'gap']
    .filter((k) => cs[k])
    .map((k) => `${k}:${cs[k]}`)
    .join(' · ');

  lastPinnedLabel = `Pinned: ${t.selector} (${t.rect.width}×${t.rect.height})`;
  lastPinnedText = [
    `Pinned UI element (${audit.url})`,
    `Viewport: ${audit.viewport.width}x${audit.viewport.height}`,
    `Selector: ${t.selector}`,
    `Rect: ${t.rect.width}x${t.rect.height} at (${t.rect.x},${t.rect.y}), overflowRight=${t.overflowRightPx}px`,
    t.text ? `Text: "${t.text}"` : '',
    `Styles: ${JSON.stringify(cs)}`,
  ].filter(Boolean).join('\n');

  el<HTMLButtonElement>('btn-pin-attach').classList.toggle(
    'hidden',
    !mcpApp?.getHostCapabilities()?.updateModelContext,
  );
  bar.classList.remove('hidden');
}

function renderSnapshot(frame: SnapshotFrame | null): void {
  if (liveCanvasActive && liveWsReady) return;
  const img = el<HTMLImageElement>('snapshot-img');
  const noSnap = el<HTMLElement>('no-snapshot');
  if (!frame) {
    img.classList.add('hidden');
    noSnap.classList.remove('hidden');
    return;
  }
  if (!frame.dataBase64) return;
  img.src = `data:${frame.mimeType};base64,${frame.dataBase64}`;
  img.classList.remove('hidden');
  noSnap.classList.add('hidden');
}

function renderActions(actions: ActionLogEntry[]): void {
  const ul = el<HTMLUListElement>('action-log');
  ul.textContent = '';
  el<HTMLElement>('menu-activity-count').textContent = String(actions.length);
  const ordered = [...actions].reverse();
  if (ordered.length === 0) {
    const li = document.createElement('li');
    li.className = 'action-item';
    li.style.color = 'var(--fg-muted)';
    li.textContent = 'No actions yet.';
    ul.appendChild(li);
    return;
  }
  for (const act of ordered) {
    const li = document.createElement('li');
    li.className = `action-item${act.ok ? '' : ' fail'}`;
    const time = document.createElement('span');
    time.className = 'action-time';
    time.textContent = formatTime(act.ts);
    const summary = document.createElement('span');
    summary.textContent = act.ok ? act.summary : `${act.summary} — ${act.error || 'error'}`;
    li.append(time, summary);
    ul.appendChild(li);
  }
}

function render(state: ObserverStatePayload): void {
  currentState = state;
  selectedSessionId = state.selectedSessionId;

  const active = state.sessions.find((s) => s.id === state.selectedSessionId) ?? null;
  const dot = el<HTMLElement>('status-dot');
  dot.className = active ? `dot ${active.status === 'running' ? 'online' : active.status}` : 'dot online';

  // Session switcher (only show dropdown if >= 2 sessions)
  const titleEl = el<HTMLElement>('header-title');
  const selectEl = el<HTMLSelectElement>('session-select');
  if (state.sessions.length > 1) {
    titleEl.classList.add('hidden');
    selectEl.classList.remove('hidden');
    selectEl.textContent = '';
    for (const s of state.sessions) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.pageTitle || s.label;
      if (s.id === state.selectedSessionId) opt.selected = true;
      selectEl.appendChild(opt);
    }
  } else {
    selectEl.classList.add('hidden');
    titleEl.classList.remove('hidden');
    titleEl.textContent = active ? active.pageTitle || active.label : 'Agent Desk';
  }

  const badgeEl = el<HTMLElement>('header-badge');
  if (active?.kind === 'browser' && active.viewport) {
    badgeEl.textContent = `${active.viewport.width}×${active.viewport.height}`;
    badgeEl.classList.remove('hidden');
  } else {
    badgeEl.classList.add('hidden');
  }

  el<HTMLElement>('header-subtitle').textContent = active
    ? active.kind === 'browser'
      ? shortUrl(active.currentUrl)
      : `${active.targetApp || 'macOS window'}`
    : 'No active sessions';

  el<HTMLElement>('menu-vault-count').textContent = String(
    state.credentials.length + state.policies.trustedApps.length,
  );

  // Banners: Handoffs
  const handoffsEl = el<HTMLElement>('handoffs-container');
  handoffsEl.textContent = '';
  const handoffs = state.handoffs ?? [];
  handoffsEl.classList.toggle('hidden', handoffs.length === 0);
  for (const hf of handoffs) {
    const b = document.createElement('div');
    b.className = 'banner';
    const text = document.createElement('div');
    text.className = 'banner-text';
    const title = document.createElement('div');
    title.className = 'banner-title';
    title.textContent = hf.title;
    const sub = document.createElement('div');
    sub.className = 'banner-sub';
    sub.textContent = hf.instructions;
    text.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'banner-actions';
    const doneBtn = document.createElement('button');
    doneBtn.className = 'btn-solid';
    doneBtn.textContent = 'Done — continue';
    doneBtn.onclick = () => void callResolveHandoff(hf, 'completed');
    actions.appendChild(doneBtn);

    const target = state.sessions.find((s) => s.id === hf.sessionId);
    if (target?.kind === 'browser') {
      const saveBtn = document.createElement('button');
      saveBtn.className = 'btn-subtle';
      saveBtn.textContent = 'Save dev & continue';
      saveBtn.onclick = () => void callResolveHandoff(hf, 'completed', 'dev');
      actions.appendChild(saveBtn);
    }

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn-text';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.onclick = () => void callResolveHandoff(hf, 'cancelled');
    actions.appendChild(cancelBtn);

    b.append(text, actions);
    handoffsEl.appendChild(b);
  }

  // Banners: Approvals
  const approvalsEl = el<HTMLElement>('approvals-container');
  approvalsEl.textContent = '';
  approvalsEl.classList.toggle('hidden', state.approvals.length === 0);
  for (const apr of state.approvals) {
    const b = document.createElement('div');
    b.className = 'banner warn';
    const text = document.createElement('div');
    text.className = 'banner-text';
    const title = document.createElement('div');
    title.className = 'banner-title';
    title.textContent =
      apr.kind === 'desktop_app'
        ? `Allow access to "${apr.target}"?`
        : `Allow saved dev login for ${apr.target}?`;
    const sub = document.createElement('div');
    sub.className = 'banner-sub';
    sub.textContent = apr.reason;
    text.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'banner-actions';
    const rememberBtn = document.createElement('button');
    rememberBtn.className = 'btn-solid';
    rememberBtn.textContent = apr.kind === 'desktop_app' ? `Trust ${apr.target}` : 'Remember & allow';
    rememberBtn.onclick = () => void callResolveApproval(apr.id, 'approved_remember');
    const onceBtn = document.createElement('button');
    onceBtn.className = 'btn-subtle';
    onceBtn.textContent = 'Allow once';
    onceBtn.onclick = () => void callResolveApproval(apr.id, 'approved_once');
    const denyBtn = document.createElement('button');
    denyBtn.className = 'btn-text';
    denyBtn.textContent = 'Deny';
    denyBtn.onclick = () => void callResolveApproval(apr.id, 'denied');
    actions.append(rememberBtn, onceBtn, denyBtn);

    b.append(text, actions);
    approvalsEl.appendChild(b);
  }

  // Empty vs live stage
  const isBrowser = active?.kind === 'browser';
  el<HTMLElement>('empty-state').classList.toggle('hidden', Boolean(active));
  el<HTMLElement>('viewport').classList.toggle('hidden', !active);
  el<HTMLElement>('btn-reload').classList.toggle('hidden', !isBrowser);
  el<HTMLElement>('btn-live').classList.toggle('hidden', !active);
  el<HTMLElement>('menu-viewport-section').classList.toggle('hidden', !isBrowser);
  el<HTMLElement>('menu-pin').classList.toggle('hidden', !isBrowser);
  el<HTMLElement>('menu-pause').classList.toggle('hidden', !active);
  el<HTMLElement>('menu-save-dev').classList.toggle('hidden', !isBrowser);
  el<HTMLElement>('menu-kill-sep').classList.toggle('hidden', !active);
  el<HTMLElement>('menu-kill').classList.toggle('hidden', !active);

  if (active) {
    if (fitModeSessionId !== active.id) {
      fitModeSessionId = active.id;
      fitMode = isBrowser && !active.viewportLocked;
      lastFitW = 0;
      lastFitH = 0;
    }

    const liveBtn = el<HTMLButtonElement>('btn-live');
    if (isBrowser) {
      liveBtn.textContent = active.liveWindowOpen ? 'Sync & close' : 'Live ↗';
      liveBtn.classList.toggle('primary', Boolean(active.liveWindowOpen));
    } else {
      liveBtn.textContent = 'Front';
      liveBtn.classList.remove('primary');
    }
    el<HTMLElement>('live-window-banner').classList.toggle('hidden', !active.liveWindowOpen);
    el<HTMLElement>('menu-pause-label').textContent =
      active.status === 'paused' ? 'Resume agent' : 'Pause agent';
    el<HTMLElement>('menu-pin-state').textContent = pinMode ? 'On' : 'Off';

    el<HTMLButtonElement>('btn-vp-fit').classList.toggle('active', fitMode);
    if (active.viewport) {
      el<HTMLButtonElement>('btn-vp-mobile').classList.toggle('active', !fitMode && active.viewport.width <= 480);
      el<HTMLButtonElement>('btn-vp-tablet').classList.toggle(
        'active',
        !fitMode && active.viewport.width > 480 && active.viewport.width <= 1024,
      );
      el<HTMLButtonElement>('btn-vp-desktop').classList.toggle('active', !fitMode && active.viewport.width > 1024);
    }

    const vpEl = el<HTMLElement>('viewport');
    const snapImg = el<HTMLImageElement>('snapshot-img');
    const snapCanvas = el<HTMLCanvasElement>('snapshot-canvas');
    vpEl.classList.toggle('fit-mode', isBrowser && fitMode);
    for (const surface of [snapImg, snapCanvas]) {
      surface.classList.toggle('fit-mode', isBrowser && fitMode);
      surface.classList.toggle('pick-mode', isBrowser && pinMode);
      surface.classList.toggle('interactive-mode', isBrowser && !pinMode);
    }

    if (isBrowser && fitMode) {
      scheduleAutoFit();
    }

    const pill = el<HTMLElement>('stage-pill');
    if (isBrowser && pinMode) {
      pill.textContent = 'Pin element · click target';
      pill.classList.remove('hidden');
    } else if (isBrowser && viewportFocused && !active.liveWindowOpen) {
      pill.textContent = 'Live · typing';
      pill.classList.remove('hidden');
    } else {
      pill.classList.add('hidden');
    }

    const originInput = el<HTMLInputElement>('cred-origin');
    if (!originInput.value && isBrowser) {
      originInput.value = safeOriginFromUrl(active.currentUrl);
    }
  }

  // Vault sheet contents
  const credList = el<HTMLElement>('cred-list');
  credList.textContent = '';
  if (state.credentials.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sheet-note';
    empty.textContent = 'No saved dev logins yet.';
    credList.appendChild(empty);
  } else {
    for (const cred of state.credentials) {
      const row = document.createElement('div');
      row.className = 'cred-item';
      const info = document.createElement('span');
      info.textContent = `${cred.label} · ${cred.username} @ ${shortUrl(cred.origin)}`;
      const del = document.createElement('button');
      del.className = 'pill-btn';
      del.textContent = 'Remove';
      del.onclick = () => void callDeleteCredential(cred.id);
      row.append(info, del);
      credList.appendChild(row);
    }
  }

  const appsEl = el<HTMLElement>('policy-trusted-apps');
  appsEl.textContent = '';
  if (state.policies.trustedApps.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'sheet-note';
    empty.textContent = 'None';
    appsEl.appendChild(empty);
  } else {
    for (const appName of state.policies.trustedApps) {
      const btn = document.createElement('button');
      btn.className = 'pill-btn';
      btn.textContent = `${appName} ×`;
      btn.onclick = () => void callManagePolicy('untrust_app', appName);
      appsEl.appendChild(btn);
    }
  }

  const originsEl = el<HTMLElement>('policy-dev-origins');
  originsEl.textContent = '';
  for (const origin of state.policies.allowedDevOrigins) {
    const btn = document.createElement('button');
    btn.className = 'pill-btn';
    btn.textContent = `${origin} ×`;
    btn.onclick = () => void callManagePolicy('remove_origin', origin);
    originsEl.appendChild(btn);
  }

  if (!(liveCanvasActive && liveWsReady)) {
    renderSnapshot(state.snapshot);
  }
  renderActions(state.actions);

  notifyParentHost('state', {
    selectedSessionId: state.selectedSessionId,
    sessionsCount: state.sessions.length,
    status: active?.status ?? null,
    url: active?.currentUrl ?? null,
    liveWindowOpen: Boolean(active?.liveWindowOpen),
    pendingHandoffs: handoffs.length,
  });
}

async function refreshState(): Promise<void> {
  if (refreshInFlight) {
    refreshQueued = true;
    return;
  }
  refreshInFlight = true;
  try {
    const state = await callObserverGetState(selectedSessionId);
    render(state);
  } catch (err) {
    el<HTMLElement>('status-dot').className = 'dot';
    if (err instanceof Error) showToast(err.message.slice(0, 48), 2500);
  } finally {
    refreshInFlight = false;
    if (refreshQueued) {
      refreshQueued = false;
      scheduleRefreshState();
    }
  }
}

function scheduleRefreshState(): void {
  if (refreshDebounceTimer !== null) return;
  refreshDebounceTimer = window.setTimeout(() => {
    refreshDebounceTimer = null;
    void refreshState();
  }, 180);
}

function wireControls(): void {
  el<HTMLSelectElement>('session-select').onchange = (ev) => {
    selectedSessionId = (ev.target as HTMLSelectElement).value;
    void refreshState();
  };

  el<HTMLButtonElement>('btn-menu').onclick = (ev) => {
    ev.stopPropagation();
    setMenuOpen(!menuOpen);
  };
  document.addEventListener('click', (ev) => {
    if (menuOpen && !el<HTMLElement>('popover-menu').contains(ev.target as Node)) {
      setMenuOpen(false);
    }
  });

  el<HTMLButtonElement>('btn-reload').onclick = () => {
    if (selectedSessionId) void callReloadPage(selectedSessionId);
  };
  el<HTMLButtonElement>('btn-live').onclick = () => {
    const active = currentState?.sessions.find((s) => s.id === selectedSessionId);
    if (!active) return;
    void callSessionControl(
      active.id,
      active.kind === 'browser' && active.liveWindowOpen ? 'finish_live_window' : 'take_over',
    );
  };

  el<HTMLButtonElement>('btn-vp-fit').onclick = () => {
    fitMode = true;
    lastFitW = 0;
    lastFitH = 0;
    setMenuOpen(false);
    if (currentState) render(currentState);
    scheduleAutoFit();
    showToast('Viewport: Auto-fit');
  };
  el<HTMLButtonElement>('btn-vp-mobile').onclick = () => {
    fitMode = false;
    if (selectedSessionId) void callSetViewport(selectedSessionId, 'mobile', undefined, true);
  };
  el<HTMLButtonElement>('btn-vp-tablet').onclick = () => {
    fitMode = false;
    if (selectedSessionId) void callSetViewport(selectedSessionId, 'tablet', undefined, true);
  };
  el<HTMLButtonElement>('btn-vp-desktop').onclick = () => {
    fitMode = false;
    if (selectedSessionId) void callSetViewport(selectedSessionId, 'desktop', undefined, true);
  };

  el<HTMLButtonElement>('menu-pin').onclick = () => {
    pinMode = !pinMode;
    setMenuOpen(false);
    if (currentState) render(currentState);
  };
  el<HTMLButtonElement>('menu-pause').onclick = () => {
    const active = currentState?.sessions.find((s) => s.id === selectedSessionId);
    setMenuOpen(false);
    if (active) void callSessionControl(active.id, active.status === 'paused' ? 'resume' : 'pause');
  };
  el<HTMLButtonElement>('menu-save-dev').onclick = () => {
    setMenuOpen(false);
    if (selectedSessionId) void callSessionControl(selectedSessionId, 'save_profile', 'dev');
  };
  el<HTMLButtonElement>('menu-activity').onclick = () => setSheet('activity');
  el<HTMLButtonElement>('menu-vault').onclick = () => setSheet('vault');
  el<HTMLButtonElement>('menu-refresh').onclick = () => {
    setMenuOpen(false);
    void refreshState();
  };
  el<HTMLButtonElement>('menu-kill').onclick = () => {
    setMenuOpen(false);
    if (selectedSessionId) void callSessionControl(selectedSessionId, 'kill');
  };

  el<HTMLButtonElement>('btn-sheet-close').onclick = () => setSheet(null);
  el<HTMLElement>('sheet-backdrop').onclick = (ev) => {
    if (ev.target === el<HTMLElement>('sheet-backdrop')) setSheet(null);
  };

  el<HTMLButtonElement>('btn-pin-attach').onclick = async () => {
    if (!mcpApp || !lastPinnedText) return;
    await mcpApp.updateModelContext({
      content: [
        {
          type: 'text',
          text: lastPinnedText,
          _meta: { 'com.google.antigravity/ui': { label: lastPinnedLabel || 'Pinned element' } },
        },
      ],
    });
    showToast('Attached to chat');
  };
  el<HTMLButtonElement>('btn-pin-copy').onclick = () => {
    if (!lastPinnedText) return;
    void navigator.clipboard?.writeText(lastPinnedText).then(() => showToast('Copied'));
  };
  el<HTMLButtonElement>('btn-pin-clear').onclick = () => {
    lastPinnedText = null;
    lastPinnedLabel = null;
    el<HTMLElement>('pinned-bar').classList.add('hidden');
    if (mcpApp?.getHostCapabilities()?.updateModelContext) {
      void mcpApp.updateModelContext({ content: [] }).catch(() => {});
    }
  };

  const viewportEl = el<HTMLElement>('viewport');
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (fitMode) scheduleAutoFit();
    });
    ro.observe(viewportEl);
  }
  viewportEl.addEventListener('focus', () => {
    viewportFocused = true;
    const active = currentState?.sessions.find((s) => s.id === selectedSessionId);
    if (active?.kind === 'browser' && !pinMode && !active.liveWindowOpen) {
      const pill = el<HTMLElement>('stage-pill');
      pill.textContent = 'Live · typing';
      pill.classList.remove('hidden');
    }
    if (mode === 'mcp' && active?.kind === 'browser' && fastFrameTimer === null) {
      fastFrameTimer = window.setInterval(() => {
        if (selectedSessionId && viewportFocused) void callFastFrame(selectedSessionId);
      }, 400);
    }
  });
  viewportEl.addEventListener('blur', () => {
    viewportFocused = false;
    void flushTextBuffer();
    if (fastFrameTimer !== null) {
      window.clearInterval(fastFrameTimer);
      fastFrameTimer = null;
    }
    if (!pinMode) el<HTMLElement>('stage-pill').classList.add('hidden');
  });

  viewportEl.addEventListener('keydown', (ev) => {
    const active = currentState?.sessions.find((s) => s.id === selectedSessionId);
    if (!active || active.kind !== 'browser' || pinMode || active.liveWindowOpen) return;

    const intent = classifyKeyboardShortcut(ev);
    if (intent.kind === 'copy') {
      ev.preventDefault();
      void triggerClipboardCopy(active.id, intent.cut);
      return;
    }
    if (intent.kind === 'paste') {
      const armedAt = Date.now();
      const targetSid = active.id;
      if (pasteFallbackTimer !== null) window.clearTimeout(pasteFallbackTimer);
      pasteFallbackTimer = window.setTimeout(() => {
        pasteFallbackTimer = null;
        if (lastPasteEventTs >= armedAt || !viewportFocused) return;
        if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
          void navigator.clipboard
            .readText()
            .then(async (text) => {
              if (!text || lastPasteEventTs >= armedAt) return;
              await flushTextBuffer();
              const frame = await callInteractiveInput(targetSid, { type: 'insertText', text });
              if (frame) renderSnapshot(frame);
            })
            .catch(() => {});
        }
      }, 40);
      return;
    }
    if (intent.kind === 'key') {
      ev.preventDefault();
      void flushTextBuffer().then(async () => {
        if (!selectedSessionId) return;
        const frame = await callInteractiveInput(selectedSessionId, { type: 'key', key: intent.key });
        if (frame) renderSnapshot(frame);
      });
      return;
    }
    if (intent.kind === 'text') {
      ev.preventDefault();
      queueInsertText(intent.text);
    }
  });

  const handleViewportPaste = (ev: ClipboardEvent) => {
    const active = currentState?.sessions.find((s) => s.id === selectedSessionId);
    if (!active || active.kind !== 'browser' || pinMode || active.liveWindowOpen) return;
    if (ev.currentTarget === window) {
      const focused = document.activeElement as HTMLElement | null;
      if (!viewportFocused && focused !== viewportEl && !(focused && viewportEl.contains(focused))) {
        return;
      }
      if (
        focused &&
        focused !== viewportEl &&
        !viewportEl.contains(focused) &&
        (focused.tagName === 'INPUT' || focused.tagName === 'TEXTAREA' || focused.isContentEditable)
      ) {
        return;
      }
    }
    const text = ev.clipboardData?.getData('text/plain');
    if (text) {
      ev.preventDefault();
      ev.stopPropagation();
      lastPasteEventTs = Date.now();
      if (pasteFallbackTimer !== null) {
        window.clearTimeout(pasteFallbackTimer);
        pasteFallbackTimer = null;
      }
      void flushTextBuffer().then(async () => {
        const frame = await callInteractiveInput(active.id, { type: 'insertText', text });
        if (frame) renderSnapshot(frame);
      });
    }
  };
  viewportEl.addEventListener('paste', handleViewportPaste);
  window.addEventListener('paste', handleViewportPaste);

  const getFrameDims = () => ({
    w: liveCanvasActive && liveFrameWidth > 0 ? liveFrameWidth : currentState?.snapshot?.width ?? liveFrameWidth,
    h: liveCanvasActive && liveFrameHeight > 0 ? liveFrameHeight : currentState?.snapshot?.height ?? liveFrameHeight,
  });

  const handleSurfaceClick = async (ev: MouseEvent, clickCount: number) => {
    const active = currentState?.sessions.find((s) => s.id === selectedSessionId);
    if (!active || active.kind !== 'browser') return;
    if (!liveCanvasActive && !currentState?.snapshot) return;
    const dims = getFrameDims();
    const coords = mapSurfaceCoords(ev.currentTarget as HTMLElement, ev, dims.w, dims.h);
    if (!coords) return;

    showRipple(ev.clientX, ev.clientY);

    if (pinMode) {
      const audit = await callPickElement(active.id, coords.x, coords.y);
      showPinnedBar(audit);
      if (audit.target) {
        notifyParentHost('pinned_element', {
          sessionId: active.id,
          selector: audit.target.selector,
          rect: audit.target.rect,
          overflowRightPx: audit.target.overflowRightPx,
          computedStyles: audit.target.computedStyles,
        });
      }
      void refreshState();
      return;
    }

    if (active.liveWindowOpen) return;
    // When live WS is open, mousedown/mouseup already dispatched this click.
    if (mode === 'web' && liveWs && liveWsReady && liveWs.readyState === WebSocket.OPEN) {
      return;
    }
    viewportEl.focus({ preventScroll: true });
    const nextFrame = await callInteractiveInput(active.id, {
      type: 'click',
      x: coords.x,
      y: coords.y,
      clickCount,
    });
    if (nextFrame) renderSnapshot(nextFrame);
  };

  const wireSurfaceEvents = (surface: HTMLElement) => {
    surface.addEventListener('mouseenter', () => {
      if (mode === 'web' && liveWsReady && !pinMode) setLiveWsMode('interactive');
    });

    surface.addEventListener('mousemove', (ev) => {
      if (mode !== 'web' || !liveWs || !liveWsReady || liveWs.readyState !== WebSocket.OPEN || pinMode) return;
      const active = currentState?.sessions.find((s) => s.id === selectedSessionId);
      if (!active || active.kind !== 'browser' || active.liveWindowOpen) return;
      if (!liveCanvasActive && !currentState?.snapshot) return;
      setLiveWsMode('interactive');
      const dims = getFrameDims();
      const coords = mapSurfaceCoords(surface, ev, dims.w, dims.h);
      if (!coords) return;
      pendingMoveCoords = coords;
      if (moveRafId === null) {
        moveRafId = window.requestAnimationFrame(() => {
          moveRafId = null;
          const next = pendingMoveCoords;
          pendingMoveCoords = null;
          if (next && liveWs && liveWsReady && liveWs.readyState === WebSocket.OPEN) {
            liveWs.send(JSON.stringify({ type: 'mousemove', x: next.x, y: next.y }));
          }
        });
      }
    });

    surface.addEventListener('mousedown', (ev) => {
      if (pinMode || mode !== 'web' || !liveWs || !liveWsReady || liveWs.readyState !== WebSocket.OPEN) return;
      const active = currentState?.sessions.find((s) => s.id === selectedSessionId);
      if (!active || active.kind !== 'browser' || active.liveWindowOpen) return;
      const dims = getFrameDims();
      const coords = mapSurfaceCoords(surface, ev, dims.w, dims.h);
      if (!coords) return;
      setLiveWsMode('interactive');
      viewportEl.focus({ preventScroll: true });
      liveWs.send(
        JSON.stringify({
          type: 'mousedown',
          x: coords.x,
          y: coords.y,
          button: ev.button === 2 ? 'right' : 'left',
        }),
      );
    });

    surface.addEventListener('mouseup', (ev) => {
      if (pinMode || mode !== 'web' || !liveWs || !liveWsReady || liveWs.readyState !== WebSocket.OPEN) return;
      const active = currentState?.sessions.find((s) => s.id === selectedSessionId);
      if (!active || active.kind !== 'browser' || active.liveWindowOpen) return;
      const dims = getFrameDims();
      const coords = mapSurfaceCoords(surface, ev, dims.w, dims.h);
      if (!coords) return;
      liveWs.send(
        JSON.stringify({
          type: 'mouseup',
          x: coords.x,
          y: coords.y,
          button: ev.button === 2 ? 'right' : 'left',
        }),
      );
    });

    surface.addEventListener('click', (ev) => void handleSurfaceClick(ev, 1));
    surface.addEventListener('dblclick', (ev) => void handleSurfaceClick(ev, 2));

    surface.addEventListener(
      'wheel',
      (ev) => {
        const active = currentState?.sessions.find((s) => s.id === selectedSessionId);
        if (!active || active.kind !== 'browser' || pinMode || active.liveWindowOpen) return;
        ev.preventDefault();
        const dims = getFrameDims();
        const scale = ev.deltaMode === 1 ? 40 : ev.deltaMode === 2 ? dims.h : 1;
        wheelAccX += ev.deltaX * scale;
        wheelAccY += ev.deltaY * scale;
        const coords = mapSurfaceCoords(surface, ev, dims.w, dims.h);
        if (coords) wheelLastCoords = coords;

        if (mode === 'web' && liveWs && liveWsReady && liveWs.readyState === WebSocket.OPEN) {
          setLiveWsMode('interactive');
          if (wheelRafId === null) {
            wheelRafId = window.requestAnimationFrame(() => {
              wheelRafId = null;
              const dx = Math.round(wheelAccX);
              const dy = Math.round(wheelAccY);
              wheelAccX = 0;
              wheelAccY = 0;
              if ((dx === 0 && dy === 0) || !liveWs || !liveWsReady || liveWs.readyState !== WebSocket.OPEN) {
                return;
              }
              const payload: InteractiveInputEvent = {
                type: 'wheel',
                deltaX: dx,
                deltaY: dy,
                ...(wheelLastCoords ? { x: wheelLastCoords.x, y: wheelLastCoords.y } : {}),
              };
              liveWs.send(JSON.stringify(payload));
            });
          }
          return;
        }

        const now = Date.now();
        if (now - lastWheelTs < 80) return;
        lastWheelTs = now;
        const dx = Math.round(wheelAccX);
        const dy = Math.round(wheelAccY);
        wheelAccX = 0;
        wheelAccY = 0;
        if (dx === 0 && dy === 0) return;
        void callInteractiveInput(active.id, {
          type: 'wheel',
          deltaX: dx,
          deltaY: dy,
          ...(wheelLastCoords ? { x: wheelLastCoords.x, y: wheelLastCoords.y } : {}),
        })
          .then((frame) => {
            if (frame) renderSnapshot(frame);
          })
          .catch(() => {});
      },
      { passive: false },
    );
  };

  wireSurfaceEvents(el<HTMLCanvasElement>('snapshot-canvas'));
  wireSurfaceEvents(el<HTMLImageElement>('snapshot-img'));

  el<HTMLFormElement>('cred-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const origin = el<HTMLInputElement>('cred-origin').value.trim();
    const label = el<HTMLInputElement>('cred-label').value.trim() || `${origin} dev`;
    const username = el<HTMLInputElement>('cred-username').value.trim();
    const password = el<HTMLInputElement>('cred-password').value;
    const autoApprove = el<HTMLInputElement>('cred-auto').checked;
    try {
      await callSaveCredential({ origin, label, username, password, autoApprove });
      el<HTMLInputElement>('cred-password').value = '';
      el<HTMLElement>('cred-feedback').textContent = `Saved "${label}" to macOS Keychain.`;
      showToast('Saved to Keychain');
    } catch (err) {
      el<HTMLElement>('cred-feedback').textContent = err instanceof Error ? err.message : String(err);
    }
  };
}

function startPolling(intervalMs = 2200): void {
  if (pollTimer !== null) window.clearInterval(pollTimer);
  pollTimer = window.setInterval(() => void refreshState(), intervalMs);
}

async function boot(): Promise<void> {
  wireControls();

  if (mode === 'mcp') {
    mcpApp = new App({ name: 'Agent Desk', version: '0.3.0' }, {});
    mcpApp.ontoolinput = () => void refreshState();
    mcpApp.ontoolresult = (result) => {
      const sc = result.structuredContent as
        | (Partial<ObserverStatePayload> & {
            session?: { id?: string };
            handoff?: { sessionId?: string };
            sessionId?: string;
          })
        | undefined;
      if (sc?.handoff?.sessionId) {
        selectedSessionId = sc.handoff.sessionId;
      } else if (sc?.session?.id) {
        selectedSessionId = sc.session.id;
      } else if (sc?.sessionId) {
        selectedSessionId = sc.sessionId;
      }
      if (sc && Array.isArray(sc.sessions) && sc.daemon) {
        render(sc as ObserverStatePayload);
      } else {
        void refreshState();
      }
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
      await refreshState();
      startPolling(2200);
      return;
    } catch {
      mode = 'web';
      mcpApp = null;
    }
  }

  await refreshState();
  connectLiveWs(selectedSessionId);
  try {
    const streamTarget = initialPathSessionId || 'all';
    const qs = new URLSearchParams({ metaOnly: '1' });
    if (webAuthToken) qs.set('token', webAuthToken);
    const es = new EventSource(`/api/sessions/${encodeURIComponent(streamTarget)}/stream?${qs.toString()}`);
    es.addEventListener('state', (ev) => {
      const st = JSON.parse((ev as MessageEvent).data) as ObserverStatePayload;
      render(st);
      connectLiveWs(selectedSessionId);
    });
    es.addEventListener('snapshot', (ev) => {
      if (liveWsReady || liveCanvasActive) return;
      const parsed = JSON.parse((ev as MessageEvent).data) as {
        sessionId: string;
        frame: SnapshotFrame;
      };
      if (!selectedSessionId || parsed.sessionId === selectedSessionId) {
        if (parsed.frame.dataBase64) renderSnapshot(parsed.frame);
        else {
          const authQs = webAuthToken ? `?token=${encodeURIComponent(webAuthToken)}` : '';
          el<HTMLImageElement>('snapshot-img').src = `/api/sessions/${encodeURIComponent(parsed.sessionId)}/frame.jpg${authQs}${authQs ? '&' : '?'}ts=${parsed.frame.ts}`;
        }
      }
    });
    for (const evt of ['action', 'session_update', 'approval', 'handoff', 'focus', 'credentials_changed', 'policies_changed']) {
      es.addEventListener(evt, scheduleRefreshState);
    }
  } catch {
    startPolling(2200);
  }
}

void boot();
