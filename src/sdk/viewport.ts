import type {
  ApprovalDecision,
  ColorScheme,
  DevCredentialMeta,
  DevicePreset,
  InteractiveInputEvent,
  LayoutAuditResult,
  ObserverStatePayload,
  SessionControlAction,
  SnapshotFrame,
  StreamMode,
} from '../shared/types.js';

export interface AgentDeskWebClientOptions {
  /** Base origin (e.g. "http://127.0.0.1:47821", or "" for same-origin proxy). */
  baseUrl?: string;
  /** Optional Bearer token for direct daemon access. Leave unset behind a backend proxy. */
  token?: string;
  /** API path prefix (default: "/api", or "/api/agent-desk" when mounted via createAgentDeskProxy). */
  apiPrefix?: string;
}

export interface WebFrameBlob {
  notModified: boolean;
  blob?: Blob;
  width?: number;
  height?: number;
  ts?: number;
  etag?: string;
}

export interface StreamHandlers {
  onState?: (state: ObserverStatePayload) => void;
  onSnapshot?: (sessionId: string, frame: SnapshotFrame) => void;
  onEvent?: (event: string, data: unknown) => void;
  onError?: (err: Event) => void;
}

export interface AgentDeskWebClient {
  getState(sessionId?: string | null, thumbs?: boolean): Promise<ObserverStatePayload>;
  fetchFrameBlob(sessionId: string, ifNoneMatch?: string): Promise<WebFrameBlob>;
  sendInput(
    sessionId: string,
    event: InteractiveInputEvent,
  ): Promise<{ ok: true; url: string; snapshot: SnapshotFrame | null }>;
  copySelection(sessionId: string, cut?: boolean): Promise<{ ok: true; text: string }>;
  pasteText(sessionId: string, text: string): Promise<{ ok: true }>;
  configure(
    sessionId: string,
    cfg: {
      preset?: DevicePreset;
      viewport?: { width: number; height: number };
      lock?: boolean;
      colorScheme?: ColorScheme;
      reload?: boolean;
    },
  ): Promise<unknown>;
  pickElement(sessionId: string, x: number, y: number): Promise<LayoutAuditResult>;
  control(
    sessionId: string,
    action: SessionControlAction,
    profileName?: string,
  ): Promise<{ ok: boolean; message: string }>;
  reload(sessionId: string): Promise<{ ok: true; url: string; snapshot: SnapshotFrame | null }>;
  resolveHandoff(
    handoffId: string,
    outcome: 'completed' | 'cancelled',
    saveProfile?: string,
  ): Promise<{ ok: boolean; url?: string }>;
  resolveApproval(approvalId: string, decision: ApprovalDecision): Promise<{ ok: boolean }>;
  saveCredential(input: {
    origin: string;
    label: string;
    username: string;
    password: string;
    autoApprove?: boolean;
  }): Promise<{ ok: boolean; credential: DevCredentialMeta }>;
  deleteCredential(id: string): Promise<{ ok: boolean }>;
  getWsUrl(sessionId: string, mode?: StreamMode): string;
  openStream(
    sessionId: string | 'all',
    handlers: StreamHandlers,
    options?: { metaOnly?: boolean },
  ): () => void;
}

/**
 * Pure-browser HTTP + SSE client for building custom UIs (React, Vue, KB Labs Studio, Electron).
 * Contains ZERO Node.js imports.
 */
export function createAgentDeskWebClient(
  options: AgentDeskWebClientOptions = {},
): AgentDeskWebClient {
  const baseUrl = (options.baseUrl ?? '').replace(/\/$/, '');
  const apiPrefix = (options.apiPrefix ?? '/api').replace(/\/$/, '');
  const token = options.token?.trim() || '';

  const buildHeaders = (extra?: HeadersInit): Headers => {
    const h = new Headers(extra);
    if (token && !h.has('Authorization')) {
      h.set('Authorization', `Bearer ${token}`);
    }
    return h;
  };

  const apiUrl = (path: string): string => `${baseUrl}${apiPrefix}${path}`;

  return {
    async getState(sessionId, thumbs = false) {
      const qs = new URLSearchParams();
      if (sessionId) qs.set('sessionId', sessionId);
      if (thumbs) qs.set('thumbs', '1');
      const q = qs.toString();
      const resp = await fetch(apiUrl(`/state${q ? `?${q}` : ''}`), {
        cache: 'no-store',
        headers: buildHeaders(),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return (await resp.json()) as ObserverStatePayload;
    },

    async fetchFrameBlob(sessionId, ifNoneMatch) {
      const resp = await fetch(
        apiUrl(`/sessions/${encodeURIComponent(sessionId)}/frame.jpg`),
        {
          cache: 'no-store',
          headers: buildHeaders(ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : undefined),
        },
      );
      if (resp.status === 304) {
        return { notModified: true, etag: resp.headers.get('etag') ?? ifNoneMatch };
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      return {
        notModified: false,
        blob,
        width: Number(resp.headers.get('x-agent-desk-frame-width') || 0) || undefined,
        height: Number(resp.headers.get('x-agent-desk-frame-height') || 0) || undefined,
        ts: Number(resp.headers.get('x-agent-desk-frame-ts') || 0) || undefined,
        etag: resp.headers.get('etag') ?? undefined,
      };
    },

    async sendInput(sessionId, event) {
      const resp = await fetch(apiUrl(`/sessions/${encodeURIComponent(sessionId)}/input`), {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(event),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return (await resp.json()) as { ok: true; url: string; snapshot: SnapshotFrame | null };
    },

    async copySelection(sessionId, cut = false) {
      const resp = await fetch(
        apiUrl(`/sessions/${encodeURIComponent(sessionId)}/clipboard/copy`),
        {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ cut }),
        },
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return (await resp.json()) as { ok: true; text: string };
    },

    async pasteText(sessionId, text) {
      const resp = await fetch(
        apiUrl(`/sessions/${encodeURIComponent(sessionId)}/clipboard/paste`),
        {
          method: 'POST',
          headers: buildHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ text }),
        },
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return (await resp.json()) as { ok: true };
    },

    async configure(sessionId, cfg) {
      const resp = await fetch(apiUrl(`/sessions/${encodeURIComponent(sessionId)}/configure`), {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(cfg),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return resp.json();
    },

    async pickElement(sessionId, x, y) {
      const resp = await fetch(apiUrl(`/sessions/${encodeURIComponent(sessionId)}/pick`), {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ x, y }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return (await resp.json()) as LayoutAuditResult;
    },

    async control(sessionId, action, profileName) {
      const resp = await fetch(apiUrl(`/sessions/${encodeURIComponent(sessionId)}/control`), {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action, ...(profileName ? { profileName } : {}) }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return (await resp.json()) as { ok: boolean; message: string };
    },

    async reload(sessionId) {
      const resp = await fetch(apiUrl(`/sessions/${encodeURIComponent(sessionId)}/reload`), {
        method: 'POST',
        headers: buildHeaders(),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return (await resp.json()) as { ok: true; url: string; snapshot: SnapshotFrame | null };
    },

    async resolveHandoff(handoffId, outcome, saveProfile) {
      const resp = await fetch(apiUrl(`/handoffs/${encodeURIComponent(handoffId)}/resolve`), {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ outcome, ...(saveProfile ? { saveProfile } : {}) }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return (await resp.json()) as { ok: boolean; url?: string };
    },

    async resolveApproval(approvalId, decision) {
      const resp = await fetch(apiUrl(`/approvals/${encodeURIComponent(approvalId)}/resolve`), {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ decision }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return (await resp.json()) as { ok: boolean };
    },

    async saveCredential(input) {
      const resp = await fetch(apiUrl('/credentials'), {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(input),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return (await resp.json()) as { ok: boolean; credential: DevCredentialMeta };
    },

    async deleteCredential(id) {
      const resp = await fetch(apiUrl(`/credentials/${encodeURIComponent(id)}`), {
        method: 'DELETE',
        headers: buildHeaders(),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return (await resp.json()) as { ok: boolean };
    },

    getWsUrl(sessionId, mode = 'preview') {
      const resolvedBase = baseUrl || (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:47821');
      const wsBase = resolvedBase.replace(/^http/i, 'ws');
      const qs = new URLSearchParams({ mode });
      if (token) qs.set('token', token);
      return `${wsBase}${apiPrefix}/sessions/${encodeURIComponent(sessionId)}/ws?${qs.toString()}`;
    },

    openStream(sessionId, handlers, streamOpts = {}) {
      const qs = new URLSearchParams();
      if (streamOpts.metaOnly) qs.set('metaOnly', '1');
      if (token) qs.set('token', token);
      const q = qs.toString();
      const es = new EventSource(
        apiUrl(`/sessions/${encodeURIComponent(sessionId)}/stream${q ? `?${q}` : ''}`),
      );

      es.addEventListener('state', (ev) => {
        const parsed = JSON.parse((ev as MessageEvent).data) as ObserverStatePayload;
        handlers.onState?.(parsed);
        handlers.onEvent?.('state', parsed);
      });
      es.addEventListener('snapshot', (ev) => {
        const parsed = JSON.parse((ev as MessageEvent).data) as {
          sessionId: string;
          frame: SnapshotFrame;
        };
        handlers.onSnapshot?.(parsed.sessionId, parsed.frame);
        handlers.onEvent?.('snapshot', parsed);
      });
      for (const evt of [
        'action',
        'session_update',
        'approval',
        'handoff',
        'focus',
        'credentials_changed',
        'policies_changed',
      ]) {
        es.addEventListener(evt, (ev) => {
          const data = JSON.parse((ev as MessageEvent).data);
          handlers.onEvent?.(evt, data);
        });
      }
      if (handlers.onError) {
        es.onerror = handlers.onError;
      }
      return () => es.close();
    },
  };
}

export interface ViewportControllerOptions {
  client: AgentDeskWebClient;
  sessionId: string;
  /** Container element observed for Auto-Fit resizing and keyboard focus. */
  container: HTMLElement;
  /** Preferred low-latency Retina rendering target (decodes binary JPEG via createImageBitmap). */
  canvas?: HTMLCanvasElement;
  /** Alternative rendering target if you prefer an <img> element. */
  img?: HTMLImageElement;
  autoFit?: boolean;
  /** Use binary WebSocket with automatic preview (~5 FPS) ↔ interactive (60 FPS) switching (default: true). */
  useWebSocket?: boolean;
  /** Use lightweight metaOnly SSE + binary /frame.jpg fallback when WebSocket is unavailable (default: true). */
  binaryFrames?: boolean;
  /** Idle ms before dropping from interactive 60 FPS back to preview ~5 FPS (default: 3000). */
  interactiveIdleMs?: number;
  onState?: (state: ObserverStatePayload) => void;
  onFrame?: (meta: { width: number; height: number; ts: number }) => void;
  onModeChange?: (mode: StreamMode) => void;
  onClipboardCopy?: (text: string, cut: boolean) => void;
  onPinned?: (audit: LayoutAuditResult) => void;
  onError?: (err: unknown) => void;
}

export interface ViewportController {
  destroy(): void;
  setAutoFit(enabled: boolean): void;
  setPinMode(enabled: boolean): void;
  setStreamMode(mode: StreamMode): void;
  setPreset(preset: DevicePreset): Promise<void>;
  reload(): Promise<void>;
  control(action: SessionControlAction, profileName?: string): Promise<void>;
  resolveHandoff(
    handoffId: string,
    outcome: 'completed' | 'cancelled',
    saveProfile?: string,
  ): Promise<{ ok: boolean; url?: string }>;
  resolveApproval(approvalId: string, decision: ApprovalDecision): Promise<{ ok: boolean }>;
}

const SPECIAL_KEYS = new Set([
  'Enter',
  'Tab',
  'Backspace',
  'Delete',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

export type KeyboardIntent =
  | { kind: 'copy'; cut: boolean }
  | { kind: 'paste' }
  | { kind: 'key'; key: string }
  | { kind: 'text'; text: string }
  | { kind: 'ignore' };

/**
 * Layout-independent keyboard classifier (uses physical `ev.code` so Russian/English/other
 * layouts all trigger Copy/Cut/Paste/Select-All/Undo identically) and preserves modifiers
 * on special navigation/editing keys. Zero Node.js dependencies.
 */
export function classifyKeyboardShortcut(ev: {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): KeyboardIntent {
  const hasPrimary = Boolean(ev.metaKey || ev.ctrlKey);
  const mod = ev.metaKey ? 'Meta' : 'Control';
  const code = ev.code || '';
  const lowerKey = ev.key.toLowerCase();

  if (hasPrimary && !ev.altKey) {
    const isCode = (targetCode: string, fallbackChar: string) =>
      code ? code === targetCode : lowerKey === fallbackChar;

    if (isCode('KeyC', 'c')) return { kind: 'copy', cut: false };
    if (isCode('KeyX', 'x')) return { kind: 'copy', cut: true };
    if (isCode('KeyV', 'v')) return { kind: 'paste' };
    if (isCode('KeyA', 'a')) return { kind: 'key', key: `${mod}+a` };
    if (isCode('KeyZ', 'z')) {
      return { kind: 'key', key: ev.shiftKey ? `${mod}+Shift+z` : `${mod}+z` };
    }
    if (isCode('KeyY', 'y')) return { kind: 'key', key: `${mod}+Shift+z` };
  }

  if (SPECIAL_KEYS.has(ev.key)) {
    const mods: string[] = [];
    if (ev.metaKey) mods.push('Meta');
    if (ev.ctrlKey) mods.push('Control');
    if (ev.altKey) mods.push('Alt');
    if (ev.shiftKey) mods.push('Shift');
    return { kind: 'key', key: mods.length > 0 ? `${mods.join('+')}+${ev.key}` : ev.key };
  }

  if (ev.key.length === 1 && !hasPrimary) {
    return { kind: 'text', text: ev.key };
  }
  return { kind: 'ignore' };
}

/**
 * Writes text to the host system clipboard via Clipboard API with a non-scrolling
 * offscreen textarea execCommand('copy') fallback for WebViews/non-secure contexts.
 */
export async function writeTextToSystemClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  if (typeof document === 'undefined') return false;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    ta.style.opacity = '0';
    const prevFocus = document.activeElement as HTMLElement | null;
    document.body.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    prevFocus?.focus?.({ preventScroll: true });
    return ok;
  } catch {
    return false;
  }
}

/**
 * Headless, framework-agnostic viewport controller for custom Studio / Electron / Web UIs.
 * Owns binary <canvas> Retina 2× rendering, exact pointer coordinate mapping,
 * Cyrillic + Cmd+V input buffering, throttled scroll, Auto-Fit ResizeObserver, and pin mode.
 */
export function attachViewportController(
  options: ViewportControllerOptions,
): ViewportController {
  const { client, sessionId, container, canvas, img } = options;
  if (!canvas && !img) {
    throw new Error('attachViewportController requires either `canvas` or `img`.');
  }

  let autoFit = options.autoFit ?? true;
  let pinMode = false;
  const binaryFrames = options.binaryFrames ?? true;
  const useWebSocket = options.useWebSocket ?? true;
  const interactiveIdleMs = options.interactiveIdleMs ?? 3000;
  let currentMode: StreamMode = 'preview';
  let idleModeTimer: number | null = null;
  let ws: WebSocket | null = null;
  let wsReady = false;
  let frameWidth = 1280;
  let frameHeight = 800;
  let lastEtag: string | undefined;
  let fetchingFrame = false;
  let pendingFetch = false;
  let activeObjectUrl: string | null = null;
  let pendingText = '';
  let textTimer: number | null = null;
  let resizeTimer: number | null = null;
  let lastFitW = 0;
  let lastFitH = 0;
  let lastWheelTs = 0;
  let wheelAccX = 0;
  let wheelAccY = 0;
  let wheelLastCoords: { x: number; y: number } | null = null;
  let wheelRafId: number | null = null;
  let pendingMoveCoords: { x: number; y: number } | null = null;
  let moveRafId: number | null = null;
  let canvasDecoding = false;
  let pendingCanvasFrame: { blob: Blob; w: number; h: number; ts: number } | null = null;
  let readyBitmap: { bitmap: ImageBitmap; w: number; h: number; ts: number } | null = null;
  let paintRafId: number | null = null;
  let lastCanvasBgKey = '';
  let lastPasteEventTs = 0;
  let pasteFallbackTimer: number | null = null;
  let destroyed = false;

  const setStreamMode = (next: StreamMode) => {
    if (next === 'interactive') {
      if (idleModeTimer !== null) window.clearTimeout(idleModeTimer);
      idleModeTimer = window.setTimeout(() => {
        if (!destroyed) setStreamMode('preview');
      }, interactiveIdleMs);
    } else if (idleModeTimer !== null) {
      window.clearTimeout(idleModeTimer);
      idleModeTimer = null;
    }
    if (currentMode === next) return;
    currentMode = next;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'setMode', mode: next }));
    }
    options.onModeChange?.(next);
  };

  const sendInputFast = (event: InteractiveInputEvent) => {
    if (ws && wsReady && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(event));
      return;
    }
    void client.sendInput(sessionId, event).catch((err) => options.onError?.(err));
  };

  const targetEl: HTMLElement = (canvas ?? img)!;

  const paintReadyBitmap = () => {
    paintRafId = null;
    const entry = readyBitmap;
    readyBitmap = null;
    if (!entry) return;
    const { bitmap, w, h, ts } = entry;
    if (!canvas || destroyed) {
      bitmap.close();
      return;
    }
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      bitmap.close();
      return;
    }

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(rect.width || w));
    const cssH = Math.max(1, Math.round(rect.height || h));
    const targetW = cssW * dpr;
    const targetH = cssH * dpr;
    if (canvas.width !== targetW || canvas.height !== targetH) {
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
    if (srcRatio > dstRatio) {
      drawH = targetW / srcRatio;
      oy = (targetH - drawH) / 2;
    } else {
      drawW = targetH * srcRatio;
      ox = (targetW - drawW) / 2;
    }
    if (ox > 0.5 || oy > 0.5) {
      const bgKey = `${targetW}x${targetH}:${Math.round(ox)}:${Math.round(oy)}:${Math.round(drawW)}:${Math.round(drawH)}`;
      if (bgKey !== lastCanvasBgKey) {
        ctx.fillStyle = '#0d1117';
        ctx.fillRect(0, 0, targetW, targetH);
        lastCanvasBgKey = bgKey;
      }
    }
    ctx.drawImage(bitmap, ox, oy, drawW, drawH);
    bitmap.close();

    frameWidth = w;
    frameHeight = h;
    options.onFrame?.({ width: w, height: h, ts });
  };

  const drawCanvasFrame = (blob: Blob, w: number, h: number, ts: number) => {
    if (!canvas || destroyed) return;
    if (typeof createImageBitmap === 'function') {
      if (canvasDecoding) {
        pendingCanvasFrame = { blob, w, h, ts };
        return;
      }
      canvasDecoding = true;
      createImageBitmap(blob)
        .then((bitmap) => {
          if (destroyed) {
            bitmap.close();
            return;
          }
          if (readyBitmap) readyBitmap.bitmap.close();
          readyBitmap = { bitmap, w, h, ts };
          if (paintRafId === null) {
            paintRafId = window.requestAnimationFrame(paintReadyBitmap);
          }
        })
        .catch(() => {})
        .finally(() => {
          canvasDecoding = false;
          if (pendingCanvasFrame && !destroyed) {
            const latest = pendingCanvasFrame;
            pendingCanvasFrame = null;
            drawCanvasFrame(latest.blob, latest.w, latest.h, latest.ts);
          }
        });
      return;
    }

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(rect.width || w));
    const cssH = Math.max(1, Math.round(rect.height || h));
    if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
      canvas.width = cssW * dpr;
      canvas.height = cssH * dpr;
    }
    const url = URL.createObjectURL(blob);
    const loader = new Image();
    loader.onload = () => {
      if (!destroyed) {
        ctx.drawImage(loader, 0, 0, canvas.width, canvas.height);
        frameWidth = w;
        frameHeight = h;
        options.onFrame?.({ width: w, height: h, ts });
      }
      URL.revokeObjectURL(url);
    };
    loader.src = url;
  };

  const renderBinaryFrame = async () => {
    if (destroyed) return;
    if (fetchingFrame) {
      pendingFetch = true;
      return;
    }
    fetchingFrame = true;
    try {
      const res = await client.fetchFrameBlob(sessionId, lastEtag);
      if (destroyed || res.notModified || !res.blob) return;
      lastEtag = res.etag;
      const w = res.width ?? frameWidth;
      const h = res.height ?? frameHeight;
      const ts = res.ts ?? Date.now();
      if (canvas) {
        drawCanvasFrame(res.blob, w, h, ts);
      } else if (img) {
        const nextUrl = URL.createObjectURL(res.blob);
        img.src = nextUrl;
        if (activeObjectUrl) URL.revokeObjectURL(activeObjectUrl);
        activeObjectUrl = nextUrl;
        frameWidth = w;
        frameHeight = h;
        options.onFrame?.({ width: w, height: h, ts });
      }
    } catch (err) {
      if (!destroyed) options.onError?.(err);
    } finally {
      fetchingFrame = false;
      if (pendingFetch && !destroyed) {
        pendingFetch = false;
        void renderBinaryFrame();
      }
    }
  };

  const renderInlineFrame = (frame: SnapshotFrame) => {
    if (destroyed) return;
    frameWidth = frame.width;
    frameHeight = frame.height;
    if (!frame.dataBase64) {
      void renderBinaryFrame();
      return;
    }
    const dataUrl = `data:${frame.mimeType};base64,${frame.dataBase64}`;
    if (img) {
      img.src = dataUrl;
      options.onFrame?.({ width: frame.width, height: frame.height, ts: frame.ts });
    } else if (canvas) {
      void fetch(dataUrl)
        .then((r) => r.blob())
        .then((b) => drawCanvasFrame(b, frame.width, frame.height, frame.ts))
        .catch(() => {});
    }
  };

  const mapPointerCoords = (ev: MouseEvent): { x: number; y: number } | null => {
    const rect = targetEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const natW = img ? img.naturalWidth || frameWidth : frameWidth;
    const natH = img ? img.naturalHeight || frameHeight : frameHeight;
    const srcRatio = natW / Math.max(1, natH);
    const boxRatio = rect.width / rect.height;
    let drawW = rect.width;
    let drawH = rect.height;
    let ox = 0;
    let oy = 0;
    if (srcRatio > boxRatio) {
      drawH = rect.width / srcRatio;
      oy = (rect.height - drawH) / 2;
    } else {
      drawW = rect.height * srcRatio;
      ox = (rect.width - drawW) / 2;
    }
    const relX = (ev.clientX - rect.left - ox) / drawW;
    const relY = (ev.clientY - rect.top - oy) / drawH;
    if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return null;
    return {
      x: Math.round(relX * frameWidth),
      y: Math.round(relY * frameHeight),
    };
  };

  const flushText = async () => {
    if (textTimer !== null) {
      window.clearTimeout(textTimer);
      textTimer = null;
    }
    if (!pendingText || destroyed) return;
    const text = pendingText;
    pendingText = '';
    setStreamMode('interactive');
    sendInputFast({ type: 'insertText', text });
  };

  const queueText = (text: string) => {
    pendingText += text;
    if (textTimer !== null) window.clearTimeout(textTimer);
    textTimer = window.setTimeout(() => void flushText(), 25);
  };

  const onPointerEnter = () => {
    if (!pinMode) setStreamMode('interactive');
  };

  const onPointerMove = (ev: MouseEvent) => {
    if (pinMode) return;
    setStreamMode('interactive');
    if (!ws || !wsReady || ws.readyState !== WebSocket.OPEN) return;
    const coords = mapPointerCoords(ev);
    if (!coords) return;
    pendingMoveCoords = coords;
    if (moveRafId === null) {
      moveRafId = window.requestAnimationFrame(() => {
        moveRafId = null;
        const next = pendingMoveCoords;
        pendingMoveCoords = null;
        if (!destroyed && next && ws && wsReady && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'mousemove', x: next.x, y: next.y }));
        }
      });
    }
  };

  const onMouseDown = (ev: MouseEvent) => {
    if (pinMode) return;
    setStreamMode('interactive');
    if (!ws || !wsReady || ws.readyState !== WebSocket.OPEN) return;
    const coords = mapPointerCoords(ev);
    if (!coords) return;
    container.focus({ preventScroll: true });
    ws.send(
      JSON.stringify({
        type: 'mousedown',
        x: coords.x,
        y: coords.y,
        button: ev.button === 2 ? 'right' : 'left',
      }),
    );
  };

  const onMouseUp = (ev: MouseEvent) => {
    if (pinMode || !ws || !wsReady || ws.readyState !== WebSocket.OPEN) return;
    const coords = mapPointerCoords(ev);
    if (!coords) return;
    ws.send(
      JSON.stringify({
        type: 'mouseup',
        x: coords.x,
        y: coords.y,
        button: ev.button === 2 ? 'right' : 'left',
      }),
    );
  };

  const onClick = (ev: MouseEvent) => {
    const coords = mapPointerCoords(ev);
    if (!coords) return;
    if (pinMode) {
      void client
        .pickElement(sessionId, coords.x, coords.y)
        .then((audit) => options.onPinned?.(audit))
        .catch((err) => options.onError?.(err));
      return;
    }
    if (ws && wsReady && ws.readyState === WebSocket.OPEN) {
      // mousedown/mouseup already delivered over WS.
      return;
    }
    setStreamMode('interactive');
    container.focus({ preventScroll: true });
    sendInputFast({
      type: 'click',
      x: coords.x,
      y: coords.y,
      clickCount: ev.detail >= 2 ? 2 : 1,
    });
  };

  const onWheel = (ev: WheelEvent) => {
    if (pinMode) return;
    ev.preventDefault();
    setStreamMode('interactive');
    const scale = ev.deltaMode === 1 ? 40 : ev.deltaMode === 2 ? frameHeight : 1;
    wheelAccX += ev.deltaX * scale;
    wheelAccY += ev.deltaY * scale;
    const coords = mapPointerCoords(ev);
    if (coords) wheelLastCoords = coords;

    if (ws && wsReady && ws.readyState === WebSocket.OPEN) {
      if (wheelRafId === null) {
        wheelRafId = window.requestAnimationFrame(() => {
          wheelRafId = null;
          const dx = Math.round(wheelAccX);
          const dy = Math.round(wheelAccY);
          wheelAccX = 0;
          wheelAccY = 0;
          if (destroyed || (dx === 0 && dy === 0) || !ws || !wsReady || ws.readyState !== WebSocket.OPEN) {
            return;
          }
          ws.send(
            JSON.stringify({
              type: 'wheel',
              deltaX: dx,
              deltaY: dy,
              ...(wheelLastCoords ? { x: wheelLastCoords.x, y: wheelLastCoords.y } : {}),
            }),
          );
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
    sendInputFast({
      type: 'wheel',
      deltaX: dx,
      deltaY: dy,
      ...(wheelLastCoords ? { x: wheelLastCoords.x, y: wheelLastCoords.y } : {}),
    });
  };

  const isContainerFocused = (): boolean => {
    const activeEl = document.activeElement;
    if (!activeEl) return false;
    return activeEl === container || container.contains(activeEl);
  };

  const triggerCopySelection = (cut: boolean) => {
    void flushText().then(() => {
      if (destroyed) return;
      if (ws && wsReady && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'clipboard_copy', cut }));
        return;
      }
      void client
        .copySelection(sessionId, cut)
        .then(async (res) => {
          if (res.text) {
            await writeTextToSystemClipboard(res.text);
            options.onClipboardCopy?.(res.text, cut);
          }
        })
        .catch((err) => options.onError?.(err));
    });
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (pinMode) return;
    setStreamMode('interactive');
    const intent = classifyKeyboardShortcut(ev);
    if (intent.kind === 'copy') {
      ev.preventDefault();
      triggerCopySelection(intent.cut);
      return;
    }
    if (intent.kind === 'paste') {
      const armedAt = Date.now();
      if (pasteFallbackTimer !== null) window.clearTimeout(pasteFallbackTimer);
      pasteFallbackTimer = window.setTimeout(() => {
        pasteFallbackTimer = null;
        if (destroyed || lastPasteEventTs >= armedAt) return;
        if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
          void navigator.clipboard
            .readText()
            .then((text) => {
              if (!destroyed && text && lastPasteEventTs < armedAt) {
                void flushText().then(() => sendInputFast({ type: 'insertText', text }));
              }
            })
            .catch(() => {});
        }
      }, 40);
      return;
    }
    if (intent.kind === 'key') {
      ev.preventDefault();
      void flushText().then(() => sendInputFast({ type: 'key', key: intent.key }));
      return;
    }
    if (intent.kind === 'text') {
      ev.preventDefault();
      queueText(intent.text);
    }
  };

  const onPaste = (ev: ClipboardEvent) => {
    if (pinMode) return;
    if (ev.currentTarget === window && !isContainerFocused()) return;
    const text = ev.clipboardData?.getData('text/plain');
    if (text) {
      ev.preventDefault();
      ev.stopPropagation();
      lastPasteEventTs = Date.now();
      if (pasteFallbackTimer !== null) {
        window.clearTimeout(pasteFallbackTimer);
        pasteFallbackTimer = null;
      }
      setStreamMode('interactive');
      void flushText().then(() => sendInputFast({ type: 'insertText', text }));
    }
  };

  const scheduleAutoFit = () => {
    if (!autoFit || destroyed) return;
    const rect = container.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 120) return;
    const w = Math.max(280, Math.min(2560, Math.round(rect.width)));
    const h = Math.max(220, Math.min(2160, Math.round(rect.height)));
    if (Math.abs(w - lastFitW) <= 8 && Math.abs(h - lastFitH) <= 8) return;
    if (resizeTimer !== null) window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      lastFitW = w;
      lastFitH = h;
      void client.configure(sessionId, { viewport: { width: w, height: h }, lock: false }).catch(() => {});
    }, 220);
  };

  if (!container.hasAttribute('tabindex')) {
    container.setAttribute('tabindex', '0');
  }
  targetEl.addEventListener('pointerenter', onPointerEnter);
  targetEl.addEventListener('mousemove', onPointerMove);
  targetEl.addEventListener('mousedown', onMouseDown);
  targetEl.addEventListener('mouseup', onMouseUp);
  targetEl.addEventListener('click', onClick);
  targetEl.addEventListener('wheel', onWheel, { passive: false });
  container.addEventListener('keydown', onKeyDown);
  container.addEventListener('paste', onPaste);
  window.addEventListener('paste', onPaste);

  const ro =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => scheduleAutoFit())
      : null;
  ro?.observe(container);

  // Connect binary WebSocket for 60 FPS interactive / ~5 FPS preview frames.
  if (useWebSocket && typeof WebSocket !== 'undefined') {
    try {
      const sock = new WebSocket(client.getWsUrl(sessionId, 'preview'));
      sock.binaryType = 'arraybuffer';
      ws = sock;
      sock.onopen = () => {
        wsReady = true;
      };
      sock.onmessage = (ev) => {
        if (destroyed) return;
        if (typeof ev.data === 'string') {
          try {
            const msg = JSON.parse(ev.data) as { type?: string; text?: string; cut?: boolean };
            if (msg.type === 'clipboard' && typeof msg.text === 'string' && msg.text.length > 0) {
              const clipText = msg.text;
              const isCut = Boolean(msg.cut);
              void writeTextToSystemClipboard(clipText).then(() => {
                options.onClipboardCopy?.(clipText, isCut);
              });
            }
          } catch {
            // Ignore malformed control frame.
          }
          return;
        }
        if (ev.data instanceof ArrayBuffer && ev.data.byteLength > 8) {
          const view = new DataView(ev.data);
          const w = view.getUint16(0, false);
          const h = view.getUint16(2, false);
          const ts = view.getUint32(4, false);
          const jpegBlob = new Blob([ev.data.slice(8)], { type: 'image/jpeg' });
          if (canvas) {
            drawCanvasFrame(jpegBlob, w, h, ts);
          } else if (img) {
            const nextUrl = URL.createObjectURL(jpegBlob);
            img.src = nextUrl;
            if (activeObjectUrl) URL.revokeObjectURL(activeObjectUrl);
            activeObjectUrl = nextUrl;
            frameWidth = w;
            frameHeight = h;
            options.onFrame?.({ width: w, height: h, ts });
          }
        }
      };
      sock.onclose = () => {
        wsReady = false;
      };
      sock.onerror = () => {
        wsReady = false;
      };
    } catch {
      ws = null;
    }
  }

  // Always keep lightweight metaOnly SSE for state, approvals, handoffs & fallback frames.
  const closeStream = client.openStream(
    sessionId,
    {
      onState: (state) => {
        options.onState?.(state);
        if (!wsReady && state.snapshot) {
          if (binaryFrames) void renderBinaryFrame();
          else renderInlineFrame(state.snapshot);
        }
      },
      onSnapshot: (_sid, frame) => {
        if (wsReady) return;
        if (binaryFrames) void renderBinaryFrame();
        else renderInlineFrame(frame);
      },
      onError: (err) => options.onError?.(err),
    },
    { metaOnly: binaryFrames || useWebSocket },
  );

  if (autoFit) scheduleAutoFit();

  return {
    destroy() {
      destroyed = true;
      closeStream();
      ws?.close();
      ws = null;
      ro?.disconnect();
      if (idleModeTimer !== null) window.clearTimeout(idleModeTimer);
      if (textTimer !== null) window.clearTimeout(textTimer);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      if (wheelRafId !== null) window.cancelAnimationFrame(wheelRafId);
      if (moveRafId !== null) window.cancelAnimationFrame(moveRafId);
      if (paintRafId !== null) window.cancelAnimationFrame(paintRafId);
      if (pasteFallbackTimer !== null) window.clearTimeout(pasteFallbackTimer);
      if (readyBitmap) {
        readyBitmap.bitmap.close();
        readyBitmap = null;
      }
      pendingCanvasFrame = null;
      if (activeObjectUrl) URL.revokeObjectURL(activeObjectUrl);
      targetEl.removeEventListener('pointerenter', onPointerEnter);
      targetEl.removeEventListener('mousemove', onPointerMove);
      targetEl.removeEventListener('mousedown', onMouseDown);
      targetEl.removeEventListener('mouseup', onMouseUp);
      targetEl.removeEventListener('click', onClick);
      targetEl.removeEventListener('wheel', onWheel);
      container.removeEventListener('keydown', onKeyDown);
      container.removeEventListener('paste', onPaste);
      window.removeEventListener('paste', onPaste);
    },
    setAutoFit(enabled) {
      autoFit = enabled;
      if (enabled) scheduleAutoFit();
    },
    setPinMode(enabled) {
      pinMode = enabled;
    },
    setStreamMode,
    async setPreset(preset) {
      autoFit = false;
      await client.configure(sessionId, { preset, lock: true });
    },
    async reload() {
      await client.reload(sessionId);
    },
    async control(action, profileName) {
      await client.control(sessionId, action, profileName);
    },
    resolveHandoff(handoffId, outcome, saveProfile) {
      return client.resolveHandoff(handoffId, outcome, saveProfile);
    },
    resolveApproval(approvalId, decision) {
      return client.resolveApproval(approvalId, decision);
    },
  };
}
