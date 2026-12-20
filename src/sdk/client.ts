import { DaemonClient, type HealthPayload } from '../mcp/daemon-client.js';
import { loadConfig, type AgentDeskConfig } from '../shared/config.js';
import type {
  ApprovalDecision,
  BrowserSnapshotResult,
  ColorScheme,
  DesktopDriverStatus,
  DevCredentialMeta,
  DevicePreset,
  HandoffKind,
  HandoffRequest,
  InteractiveInputEvent,
  LayoutAuditResult,
  ObserverStatePayload,
  PolicyConfig,
  RpcResponse,
  SessionControlAction,
  SessionInfo,
  SnapshotFrame,
} from '../shared/types.js';
import type { SaveCredentialInput } from '../daemon/keychain-vault.js';
import type {
  BrowserActInput,
  ConfigureBrowserInput,
  InspectLayoutInput,
  StartBrowserSessionInput,
} from '../daemon/browser-pool.js';
import type {
  DesktopActInput,
  DesktopRunStepsInput,
} from '../daemon/desktop-backend.js';

export interface AgentDeskClientOptions {
  /** Custom Hub Daemon URL (e.g. "http://127.0.0.1:47821"). */
  baseUrl?: string;
  /** Explicit Bearer auth token (skips reading tokenPath). */
  authToken?: string;
  /** Optional logical namespace isolating this harness/workspace's sessions inside a shared daemon. */
  defaultNamespace?: string;
  /** Automatically spawn/upgrade the local Hub Daemon on demand (default: true when using default local config). */
  autoStart?: boolean;
  /** Optional partial config overrides. */
  config?: Partial<AgentDeskConfig>;
}

export interface BinaryFrameResult {
  notModified: boolean;
  bytes?: Uint8Array;
  mimeType?: string;
  width?: number;
  height?: number;
  ts?: number;
  etag?: string;
}

export interface DeskStatusResult {
  daemon: {
    pid: number;
    port: number;
    version?: string;
    buildStamp?: string;
    uptimeMs: number;
    focusOwner: string | null;
    focusQueueLength: number;
  };
  desktopDriver: DesktopDriverStatus;
  sessions: SessionInfo[];
  pendingApprovals: ObserverStatePayload['approvals'];
  profiles: string[];
}

export interface HandoffResponse {
  handoff: HandoffRequest;
  previewUrl: string;
  url?: string;
  humanActionsCount?: number;
}

/**
 * Typed Node/backend SDK client for Agent Desk.
 * Talks directly to the shared Hub Daemon over authenticated HTTP JSON-RPC,
 * binary JPEG frames, and SSE — zero MCP dependency required.
 */
export class AgentDeskClient {
  readonly baseUrl: string;
  private readonly daemon?: DaemonClient;
  private readonly explicitToken?: string;
  private readonly defaultNamespace?: string;
  private readonly autoStart: boolean;

  constructor(options: AgentDeskClientOptions = {}) {
    this.defaultNamespace = options.defaultNamespace?.trim() || undefined;
    if (options.baseUrl) {
      this.baseUrl = options.baseUrl.replace(/\/$/, '');
      this.explicitToken = options.authToken;
      this.autoStart = options.autoStart ?? false;
      if (this.autoStart) {
        this.daemon = new DaemonClient({ ...loadConfig(), ...options.config });
      }
    } else {
      const cfg = { ...loadConfig(), ...options.config };
      this.daemon = new DaemonClient(cfg);
      this.baseUrl = this.daemon.baseUrl;
      this.explicitToken = options.authToken;
      this.autoStart = options.autoStart ?? true;
    }
  }

  private async getToken(forceReload = false): Promise<string | undefined> {
    if (this.explicitToken) return this.explicitToken;
    if (this.daemon) return this.daemon.readToken(forceReload);
    return undefined;
  }

  async ensureRunning(timeoutMs = 6000): Promise<void> {
    if (this.daemon && this.autoStart) {
      await this.daemon.ensureRunning(timeoutMs);
    }
  }

  async getHealth(): Promise<HealthPayload | null> {
    try {
      const resp = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (!resp.ok) return null;
      return (await resp.json()) as HealthPayload;
    } catch {
      return null;
    }
  }

  async stopDaemon(): Promise<boolean> {
    if (!this.daemon) {
      try {
        await this.call('daemon_shutdown', {});
        return true;
      } catch {
        return false;
      }
    }
    return this.daemon.stopIfRunning();
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    if (this.daemon && this.autoStart) {
      return this.daemon.call<T>(method, params);
    }

    const sendOnce = async (forceReload: boolean) => {
      const token = await this.getToken(forceReload);
      return fetch(`${this.baseUrl}/rpc/call`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ method, params }),
        signal: AbortSignal.timeout(130_000),
      });
    };

    let resp = await sendOnce(false);
    if (resp.status === 401 && !this.explicitToken && this.daemon) {
      resp = await sendOnce(true);
    }
    if (!resp.ok) {
      throw new Error(`Agent Desk RPC HTTP ${resp.status}`);
    }
    const payload = (await resp.json()) as RpcResponse<T>;
    if (!payload.ok) {
      throw new Error(payload.error || `RPC ${method} failed`);
    }
    return payload.result as T;
  }

  // ---- Desk & Observer ----

  getStatus(probeDesktop = false, namespace = this.defaultNamespace): Promise<DeskStatusResult> {
    return this.call<DeskStatusResult>('desk.status', {
      probeDesktop,
      ...(namespace ? { namespace } : {}),
    });
  }

  getState(
    options: {
      sessionId?: string | null;
      probeDesktop?: boolean;
      includeAllThumbnails?: boolean;
      namespace?: string;
    } = {},
  ): Promise<ObserverStatePayload> {
    const ns = options.namespace ?? this.defaultNamespace;
    return this.call<ObserverStatePayload>('observer.getState', {
      sessionId: options.sessionId ?? undefined,
      probeDesktop: Boolean(options.probeDesktop),
      includeAllThumbnails: Boolean(options.includeAllThumbnails),
      ...(ns ? { namespace: ns } : {}),
    });
  }

  saveCredential(input: SaveCredentialInput): Promise<DevCredentialMeta> {
    return this.call<DevCredentialMeta>('observer.saveCredential', input as unknown as Record<string, unknown>);
  }

  deleteCredential(id: string): Promise<{ ok: boolean }> {
    return this.call<{ ok: boolean }>('observer.deleteCredential', { id });
  }

  startTrace(
    sessionId: string,
    options: { screenshots?: boolean; snapshots?: boolean } = {},
  ): Promise<{ ok: true; sessionId: string }> {
    return this.call('browser.startTrace', { sessionId, ...options });
  }

  stopTrace(sessionId: string): Promise<{ ok: true; path: string; sizeBytes: number }> {
    return this.call('browser.stopTrace', { sessionId });
  }

  getFastFrame(sessionId: string): Promise<{
    sessionId: string;
    status: string;
    url: string;
    liveWindowOpen: boolean;
    snapshot: SnapshotFrame | null;
  }> {
    return this.call('observer.getFrame', { sessionId });
  }

  /**
   * Fetch the latest frame as raw binary bytes (no base64/JSON inflation).
   * Pass `ifNoneMatch` from a previous `etag` to receive `304 Not Modified`.
   */
  async fetchFrameBytes(
    sessionId: string,
    ifNoneMatch?: string,
  ): Promise<BinaryFrameResult> {
    await this.ensureRunning();
    const token = await this.getToken(false);
    const resp = await fetch(
      `${this.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/frame.jpg`,
      {
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : {}),
        },
      },
    );
    if (resp.status === 304) {
      return { notModified: true, etag: resp.headers.get('etag') ?? ifNoneMatch };
    }
    if (!resp.ok) {
      throw new Error(`fetchFrameBytes HTTP ${resp.status}`);
    }
    const buf = new Uint8Array(await resp.arrayBuffer());
    return {
      notModified: false,
      bytes: buf,
      mimeType: resp.headers.get('content-type') || 'image/jpeg',
      width: Number(resp.headers.get('x-agent-desk-frame-width') || 0) || undefined,
      height: Number(resp.headers.get('x-agent-desk-frame-height') || 0) || undefined,
      ts: Number(resp.headers.get('x-agent-desk-frame-ts') || 0) || undefined,
      etag: resp.headers.get('etag') ?? undefined,
    };
  }

  controlSession(
    sessionId: string,
    action: SessionControlAction,
    profileName?: string,
  ): Promise<{ ok: boolean; message: string }> {
    return this.call('observer.control', {
      sessionId,
      action,
      ...(profileName ? { profileName } : {}),
    });
  }

  requestHandoff(params: {
    sessionId: string;
    kind: HandoffKind;
    title: string;
    instructions: string;
    wait?: boolean;
    timeoutMs?: number;
  }): Promise<HandoffResponse> {
    return this.call<HandoffResponse>('desk.requestHandoff', params);
  }

  resolveHandoff(params: {
    handoffId: string;
    outcome: 'completed' | 'cancelled';
    saveProfile?: string;
  }): Promise<{ ok: boolean; handoff: HandoffRequest; url?: string }> {
    return this.call('observer.resolveHandoff', params);
  }

  resolveApproval(
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<{ ok: boolean; approval: unknown }> {
    return this.call('observer.resolveApproval', { approvalId, decision });
  }

  managePolicy(
    action: 'trust_app' | 'untrust_app' | 'add_origin' | 'remove_origin',
    value: string,
  ): Promise<{ ok: boolean; policies: PolicyConfig }> {
    return this.call('observer.managePolicy', { action, value });
  }

  // ---- Browser ----

  startBrowser(input: StartBrowserSessionInput = {}): Promise<{
    session: SessionInfo;
    snapshot: BrowserSnapshotResult;
  }> {
    const ns = input.namespace ?? this.defaultNamespace;
    return this.call('browser.start', {
      ...input,
      ...(ns ? { namespace: ns } : {}),
    } as Record<string, unknown>);
  }

  configureBrowser(input: ConfigureBrowserInput): Promise<BrowserSnapshotResult> {
    return this.call('browser.configure', input as unknown as Record<string, unknown>);
  }

  inspectLayout(input: InspectLayoutInput): Promise<LayoutAuditResult> {
    return this.call('browser.inspectLayout', input as unknown as Record<string, unknown>);
  }

  navigate(sessionId: string, url: string): Promise<BrowserSnapshotResult> {
    return this.call('browser.navigate', { sessionId, url });
  }

  snapshot(
    sessionId: string,
    options: { includeImage?: boolean; maxElements?: number } = {},
  ): Promise<BrowserSnapshotResult> {
    return this.call('browser.snapshot', { sessionId, ...options });
  }

  act(input: BrowserActInput): Promise<BrowserSnapshotResult> {
    return this.call('browser.act', input as unknown as Record<string, unknown>);
  }

  authList(origin?: string): Promise<{ origin?: string; credentials: DevCredentialMeta[] }> {
    return this.call('browser.authList', origin ? { origin } : {});
  }

  authLogin(
    sessionId: string,
    credentialId: string,
  ): Promise<{ ok: true; urlAfter: string; titleAfter: string; label: string }> {
    return this.call('browser.authLogin', { sessionId, credentialId });
  }

  saveProfile(sessionId: string, profileName: string): Promise<{ ok: true; path: string }> {
    return this.call('browser.saveProfile', { sessionId, profileName });
  }

  closeBrowser(
    sessionId: string,
    saveProfile?: string,
  ): Promise<{ ok: true; savedProfilePath?: string }> {
    return this.call('browser.close', {
      sessionId,
      ...(saveProfile ? { saveProfile } : {}),
    });
  }

  interactiveInput(
    sessionId: string,
    event: InteractiveInputEvent,
  ): Promise<{ ok: true; url: string; snapshot: SnapshotFrame | null }> {
    return this.call('browser.interactiveInput', {
      sessionId,
      ...(event as Record<string, unknown>),
    });
  }

  clipboardCopy(sessionId: string, cut = false): Promise<{ ok: true; text: string }> {
    return this.call('browser.clipboardCopy', { sessionId, cut });
  }

  clipboardPaste(sessionId: string, text: string): Promise<{ ok: true }> {
    return this.call('browser.clipboardPaste', { sessionId, text });
  }

  reload(sessionId: string): Promise<{ ok: true; url: string; snapshot: SnapshotFrame | null }> {
    return this.call('browser.reload', { sessionId });
  }

  // ---- Desktop (macOS cua-driver) ----

  listWindows(params: { app?: string; onScreenOnly?: boolean } = {}): Promise<{
    text: string;
    windows: unknown;
  }> {
    return this.call('desktop.listWindows', params);
  }

  inspectWindow(params: {
    sessionId?: string;
    namespace?: string;
    pid: number;
    windowId: number;
    app?: string;
    query?: string;
    maxElements?: number;
    timeoutMs?: number;
    maxDepth?: number;
    since?: string;
    includeScreenshot?: boolean;
  }): Promise<{
    sessionId: string;
    text: string;
    structured: Record<string, unknown> | null;
    snapshot: SnapshotFrame | null;
  }> {
    const ns = params.namespace ?? this.defaultNamespace;
    return this.call('desktop.inspect', {
      ...params,
      ...(ns ? { namespace: ns } : {}),
    });
  }

  desktopAct(input: DesktopActInput): Promise<{
    sessionId: string;
    delivery: 'background' | 'foreground' | 'ax';
    ok: boolean;
    text: string;
    structured: Record<string, unknown> | null;
  }> {
    return this.call('desktop.act', input as unknown as Record<string, unknown>);
  }

  desktopRunSteps(input: DesktopRunStepsInput): Promise<{
    sessionId: string;
    delivery: 'background' | 'foreground';
    ok: boolean;
    text: string;
    structured: Record<string, unknown> | null;
  }> {
    return this.call('desktop.runSteps', input as unknown as Record<string, unknown>);
  }

  // ---- Streaming SSE ----

  /**
   * Subscribe to real-time daemon events over SSE using native fetch streaming.
   * Pass `metaOnly: true` to receive lightweight snapshot notifications without
   * base64 payloads and pair with `fetchFrameBytes(sessionId)`.
   * Returns an unsubscribe function.
   */
  subscribe(
    sessionId: string | 'all',
    onEvent: (event: string, data: unknown) => void,
    options: {
      metaOnly?: boolean;
      namespace?: string;
      signal?: AbortSignal;
      onError?: (err: unknown) => void;
    } = {},
  ): () => void {
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const qs = new URLSearchParams();
    if (options.metaOnly) qs.set('metaOnly', '1');
    const ns = options.namespace ?? this.defaultNamespace;
    if (ns) qs.set('namespace', ns);
    const q = qs.toString();
    const streamUrl = `${this.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/stream${q ? `?${q}` : ''}`;

    void (async () => {
      try {
        await this.ensureRunning();
        const token = await this.getToken(false);
        const resp = await fetch(streamUrl, {
          headers: {
            Accept: 'text/event-stream',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          signal: controller.signal,
        });
        if (!resp.ok || !resp.body) {
          throw new Error(`SSE stream HTTP ${resp.status}`);
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() ?? '';

          for (const block of blocks) {
            if (!block || block.startsWith(':')) continue;
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length === 0) continue;
            const rawData = dataLines.join('\n');
            try {
              onEvent(eventName, JSON.parse(rawData));
            } catch {
              onEvent(eventName, rawData);
            }
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          options.onError?.(err);
        }
      }
    })();

    return () => {
      options.signal?.removeEventListener('abort', onExternalAbort);
      controller.abort();
    };
  }
}

export type {
  BrowserActInput,
  ColorScheme,
  ConfigureBrowserInput,
  DesktopActInput,
  DesktopRunStepsInput,
  DevicePreset,
  InspectLayoutInput,
  SaveCredentialInput,
  StartBrowserSessionInput,
};
