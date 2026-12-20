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

function mapKeyboardEvent(ev: KeyboardEvent): string | null {
  if (ev.metaKey || ev.ctrlKey) {
    const k = ev.key.toLowerCase();
    if (k === 'a' || k === 'c' || k === 'x' || k === 'z') {
      return `${ev.metaKey ? 'Meta' : 'Control'}+${k}`;
    }
    return null;
  }
  return SPECIAL_KEYS.has(ev.key) ? ev.key : null;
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
  let lastMoveTs = 0;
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

  const drawCanvasFrame = async (blob: Blob, w: number, h: number, ts: number) => {
    if (!canvas || destroyed) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(rect.width || w));
    const cssH = Math.max(1, Math.round(rect.height || h));
    if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
      canvas.width = cssW * dpr;
      canvas.height = cssH * dpr;
    }

    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(blob);
      if (destroyed) {
        bitmap.close();
        return;
      }
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const srcRatio = bitmap.width / bitmap.height;
      const dstRatio = canvas.width / canvas.height;
      let drawW = canvas.width;
      let drawH = canvas.height;
      let ox = 0;
      let oy = 0;
      if (srcRatio > dstRatio) {
        drawH = canvas.width / srcRatio;
        oy = (canvas.height - drawH) / 2;
      } else {
        drawW = canvas.height * srcRatio;
        ox = (canvas.width - drawW) / 2;
      }
      ctx.drawImage(bitmap, ox, oy, drawW, drawH);
      bitmap.close();
    } else {
      const url = URL.createObjectURL(blob);
      const loader = new Image();
      loader.onload = () => {
        if (!destroyed) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(loader, 0, 0, canvas.width, canvas.height);
        }
        URL.revokeObjectURL(url);
      };
      loader.src = url;
    }

    frameWidth = w;
    frameHeight = h;
    options.onFrame?.({ width: w, height: h, ts });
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
        await drawCanvasFrame(res.blob, w, h, ts);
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
    const now = Date.now();
    if (now - lastMoveTs < 30) return;
    lastMoveTs = now;
    const coords = mapPointerCoords(ev);
    if (!coords) return;
    ws.send(JSON.stringify({ type: 'mousemove', x: coords.x, y: coords.y }));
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
    const now = Date.now();
    if (now - lastWheelTs < 24) return;
    lastWheelTs = now;
    sendInputFast({ type: 'wheel', deltaX: ev.deltaX, deltaY: ev.deltaY });
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (pinMode) return;
    setStreamMode('interactive');
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'v') return;
    const mapped = mapKeyboardEvent(ev);
    if (mapped) {
      ev.preventDefault();
      void flushText().then(() => sendInputFast({ type: 'key', key: mapped }));
      return;
    }
    if (ev.key.length === 1 && !ev.metaKey && !ev.ctrlKey) {
      ev.preventDefault();
      queueText(ev.key);
    }
  };

  const onPaste = (ev: ClipboardEvent) => {
    if (pinMode) return;
    const text = ev.clipboardData?.getData('text/plain');
    if (text) {
      ev.preventDefault();
      queueText(text);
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
        if (ev.data instanceof ArrayBuffer && ev.data.byteLength > 8) {
          const view = new DataView(ev.data);
          const w = view.getUint16(0, false);
          const h = view.getUint16(2, false);
          const ts = view.getUint32(4, false);
          const jpegBlob = new Blob([ev.data.slice(8)], { type: 'image/jpeg' });
          if (canvas) {
            void drawCanvasFrame(jpegBlob, w, h, ts);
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
      if (activeObjectUrl) URL.revokeObjectURL(activeObjectUrl);
      targetEl.removeEventListener('pointerenter', onPointerEnter);
      targetEl.removeEventListener('mousemove', onPointerMove);
      targetEl.removeEventListener('mousedown', onMouseDown);
      targetEl.removeEventListener('mouseup', onMouseUp);
      targetEl.removeEventListener('click', onClick);
      targetEl.removeEventListener('wheel', onWheel);
      container.removeEventListener('keydown', onKeyDown);
      container.removeEventListener('paste', onPaste);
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
