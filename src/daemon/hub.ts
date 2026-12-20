import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { AgentDeskConfig } from '../shared/config.js';
import type {
  ApprovalDecision,
  ColorScheme,
  DevicePreset,
  HandoffKind,
  HandoffRequest,
  InteractiveInputEvent,
  ObserverStatePayload,
  SessionControlAction,
  SnapshotFrame,
} from '../shared/types.js';
import {
  BrowserPool,
  type BrowserActInput,
  type ConfigureBrowserInput,
  type InspectLayoutInput,
} from './browser-pool.js';
import { DesktopBackend, type DesktopActInput, type DesktopRunStepsInput } from './desktop-backend.js';
import { FocusArbiter } from './focus-arbiter.js';
import { KeychainVault, type SaveCredentialInput } from './keychain-vault.js';
import { PolicyStore } from './policy-store.js';
import { SessionManager } from './session-manager.js';

const execFileAsync = promisify(execFile);

export interface AgentDeskHubOptions {
  authToken?: string;
  version?: string;
  buildStamp?: string;
  onShutdownRequest?: () => void;
}

export class AgentDeskHub {
  readonly config: AgentDeskConfig;
  readonly startedAt = Date.now();
  readonly authToken?: string;
  readonly version?: string;
  readonly buildStamp?: string;
  private readonly onShutdownRequest?: () => void;
  readonly sessions: SessionManager;
  readonly focusArbiter: FocusArbiter;
  readonly policies: PolicyStore;
  readonly vault: KeychainVault;
  readonly browser: BrowserPool;
  readonly desktop: DesktopBackend;
  private idleTimer?: NodeJS.Timeout;
  private handoffs = new Map<string, HandoffRequest>();
  private handoffWaiters = new Map<
    string,
    { resolve: (h: HandoffRequest) => void; timer: NodeJS.Timeout }
  >();

  constructor(config: AgentDeskConfig, options: AgentDeskHubOptions = {}) {
    this.config = config;
    this.authToken = options.authToken;
    this.version = options.version;
    this.buildStamp = options.buildStamp;
    this.onShutdownRequest = options.onShutdownRequest;
    this.sessions = new SessionManager();
    this.focusArbiter = new FocusArbiter({
      onChange: (owner, queueLength) => {
        this.sessions.emit({ type: 'focus', owner, queueLength });
      },
    });
    this.policies = new PolicyStore({
      policiesPath: config.policiesPath,
      onApprovalChange: (approval) => {
        this.sessions.emit({ type: 'approval', approval });
      },
      onPoliciesChange: () => {
        this.sessions.emit({ type: 'policies_changed' });
      },
    });
    this.vault = new KeychainVault({
      credentialsPath: config.credentialsPath,
      serviceName: config.keychainService,
      onChange: () => {
        this.sessions.emit({ type: 'credentials_changed' });
      },
    });
    this.browser = new BrowserPool({
      profilesDir: config.profilesDir,
      downloadsDir: config.downloadsDir,
      tracesDir: config.tracesDir,
      sessions: this.sessions,
      policies: this.policies,
      vault: this.vault,
      proxy: config.browserProxy
        ? { server: config.browserProxy, bypass: config.browserProxyBypass }
        : undefined,
    });
    this.desktop = new DesktopBackend({
      cuaDriverBin: config.cuaDriverBin,
      sessions: this.sessions,
      policies: this.policies,
      focusArbiter: this.focusArbiter,
    });
  }

  async init(): Promise<void> {
    await this.policies.load();
    await this.vault.load();
    if (this.config.sessionIdleTtlMs > 0) {
      this.idleTimer = setInterval(() => {
        void this.sweepIdleSessions();
      }, 60_000);
      this.idleTimer.unref?.();
    }
  }

  async sweepIdleSessions(now = Date.now()): Promise<number> {
    if (this.config.sessionIdleTtlMs <= 0) return 0;
    let closed = 0;
    for (const s of this.sessions.list(false)) {
      if (s.kind !== 'browser' || s.status !== 'running') continue;
      if (now - s.updatedAt > this.config.sessionIdleTtlMs) {
        await this.browser.closeSession(s.id);
        closed += 1;
      }
    }
    return closed;
  }

  async managePolicy(
    action: 'trust_app' | 'untrust_app' | 'add_origin' | 'remove_origin',
    value: string,
  ) {
    switch (action) {
      case 'trust_app':
        await this.policies.trustApp(value);
        break;
      case 'untrust_app':
        await this.policies.untrustApp(value);
        break;
      case 'add_origin':
        await this.policies.addAllowedDevOrigin(value);
        break;
      case 'remove_origin':
        await this.policies.removeAllowedDevOrigin(value);
        break;
    }
    return { ok: true, policies: this.policies.getPolicies() };
  }

  listHandoffs(includeResolved = false): HandoffRequest[] {
    const all = Array.from(this.handoffs.values());
    const filtered = includeResolved
      ? all
      : all.filter((h) => h.status === 'pending');
    return filtered.sort((a, b) => b.createdAt - a.createdAt);
  }

  async requestHandoff(params: {
    sessionId: string;
    kind: HandoffKind;
    title: string;
    instructions: string;
    wait?: boolean;
    timeoutMs?: number;
  }): Promise<{
    handoff: HandoffRequest;
    previewUrl: string;
    url?: string;
    humanActionsCount?: number;
  }> {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${params.sessionId}`);
    }

    // Cancel any previous pending handoff for the same session.
    for (const existing of this.handoffs.values()) {
      if (existing.sessionId === params.sessionId && existing.status === 'pending') {
        await this.resolveHandoff({
          handoffId: existing.id,
          outcome: 'cancelled',
        });
      }
    }

    const handoff: HandoffRequest = {
      id: `hf_${randomUUID().slice(0, 8)}`,
      sessionId: params.sessionId,
      kind: params.kind,
      title: params.title.trim(),
      instructions: params.instructions.trim(),
      blocking: Boolean(params.wait),
      status: 'pending',
      createdAt: Date.now(),
    };
    this.handoffs.set(handoff.id, handoff);
    this.sessions.setStatus(params.sessionId, 'waiting_human');
    this.sessions.recordAction(params.sessionId, {
      tool: 'desk_request_handoff',
      summary: `Waiting for human (${handoff.kind}): ${handoff.title}`,
      ok: true,
    });
    this.sessions.emit({ type: 'handoff', handoff: { ...handoff } });

    const previewUrl = `http://${this.config.host}:${this.config.port}/s/${params.sessionId}`;

    if (!params.wait) {
      return {
        handoff: { ...handoff },
        previewUrl,
        url: session.currentUrl,
        humanActionsCount: session.humanActionsCount ?? 0,
      };
    }

    const timeoutMs = params.timeoutMs ?? 180_000;
    const resolved = await new Promise<HandoffRequest>((resolve) => {
      const timer = setTimeout(() => {
        if (this.handoffWaiters.has(handoff.id)) {
          void this.resolveHandoff({
            handoffId: handoff.id,
            outcome: 'cancelled',
          });
        }
      }, timeoutMs);
      timer.unref?.();
      this.handoffWaiters.set(handoff.id, { resolve, timer });
    });

    const latest = this.sessions.get(params.sessionId);
    return {
      handoff: resolved,
      previewUrl,
      url: resolved.urlAfter ?? latest?.currentUrl,
      humanActionsCount: latest?.humanActionsCount ?? 0,
    };
  }

  async resolveHandoff(params: {
    handoffId: string;
    outcome: 'completed' | 'cancelled';
    saveProfile?: string;
  }): Promise<{ ok: boolean; handoff: HandoffRequest; url?: string }> {
    const handoff = this.handoffs.get(params.handoffId);
    if (!handoff) {
      throw new Error(`Handoff not found: ${params.handoffId}`);
    }

    let urlAfter: string | undefined;
    const session = this.sessions.get(handoff.sessionId);
    if (session?.kind === 'browser') {
      if (params.outcome === 'completed' && params.saveProfile?.trim()) {
        await this.browser.saveProfile(handoff.sessionId, params.saveProfile.trim());
        handoff.savedProfile = params.saveProfile.trim();
      }
      urlAfter = this.browser.getCurrentUrl(handoff.sessionId) ?? session.currentUrl;
      await this.browser.snapshot(handoff.sessionId, { includeImage: true }).catch(() => {});
    }

    handoff.status = params.outcome;
    handoff.urlAfter = urlAfter;
    handoff.resolvedAt = Date.now();

    if (session && session.status !== 'closed') {
      this.sessions.setStatus(handoff.sessionId, 'running');
    }
    this.sessions.recordAction(handoff.sessionId, {
      tool: 'observer:handoff_resolved',
      summary:
        params.outcome === 'completed'
          ? `Human completed "${handoff.title}"${handoff.savedProfile ? ` (saved profile: ${handoff.savedProfile})` : ''}`
          : `Human cancelled "${handoff.title}"`,
      ok: params.outcome === 'completed',
    });

    const waiter = this.handoffWaiters.get(handoff.id);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.handoffWaiters.delete(handoff.id);
      waiter.resolve({ ...handoff });
    }

    this.sessions.emit({ type: 'handoff', handoff: { ...handoff } });
    return { ok: true, handoff: { ...handoff }, url: urlAfter };
  }

  async getObserverState(
    selectedSessionId?: string | null,
    probeDesktop = false,
    includeAllThumbnails = false,
    includeAuthToken = false,
    namespace?: string,
  ): Promise<ObserverStatePayload> {
    const sessions = this.sessions.list(false, namespace);
    const chosenId =
      selectedSessionId && sessions.some((s) => s.id === selectedSessionId)
        ? selectedSessionId
        : sessions[0]?.id ?? null;

    const desktopDriver = await this.desktop.getStatus(probeDesktop);
    const profiles = await this.browser.listProfiles();

    const sessionThumbnails: Record<string, SnapshotFrame | null> | undefined =
      includeAllThumbnails
        ? Object.fromEntries(
            sessions.map((s) => [s.id, this.sessions.getSnapshot(s.id)]),
          )
        : undefined;

    return {
      daemon: {
        pid: process.pid,
        port: this.config.port,
        ...(this.version ? { version: this.version } : {}),
        ...(this.buildStamp ? { buildStamp: this.buildStamp } : {}),
        ...(includeAuthToken && this.authToken ? { authToken: this.authToken } : {}),
        uptimeMs: Date.now() - this.startedAt,
        focusOwner: this.focusArbiter.getOwner(),
        focusQueueLength: this.focusArbiter.getQueueLength(),
      },
      desktopDriver,
      sessions,
      selectedSessionId: chosenId,
      snapshot: chosenId ? this.sessions.getSnapshot(chosenId) : null,
      ...(sessionThumbnails ? { sessionThumbnails } : {}),
      actions: chosenId ? this.sessions.getActions(chosenId, 25) : [],
      approvals: this.policies.listApprovals(false),
      handoffs: this.listHandoffs(false),
      credentials: this.vault.list(),
      policies: this.policies.getPolicies(),
      profiles,
    };
  }

  async controlSession(
    sessionId: string,
    action: SessionControlAction,
    profileName?: string,
  ): Promise<{ ok: boolean; message: string; state?: ObserverStatePayload }> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    switch (action) {
      case 'pause':
        this.sessions.setStatus(sessionId, 'paused');
        this.sessions.recordAction(sessionId, {
          tool: 'observer:pause',
          summary: 'Paused by user',
          ok: true,
        });
        return { ok: true, message: `Session ${sessionId} paused` };

      case 'resume':
        this.sessions.setStatus(sessionId, 'running');
        this.sessions.recordAction(sessionId, {
          tool: 'observer:resume',
          summary: 'Resumed by user',
          ok: true,
        });
        return { ok: true, message: `Session ${sessionId} resumed` };

      case 'kill':
        if (session.kind === 'browser') {
          await this.browser.closeSession(sessionId);
        } else {
          this.sessions.setStatus(sessionId, 'closed');
        }
        return { ok: true, message: `Session ${sessionId} closed` };

      case 'save_profile': {
        if (session.kind !== 'browser') {
          throw new Error('save_profile is only supported for browser sessions');
        }
        const name = profileName?.trim() || 'dev';
        const outPath = await this.browser.saveProfile(sessionId, name);
        return { ok: true, message: `Saved profile "${name}" to ${outPath}` };
      }

      case 'take_over': {
        if (session.kind === 'browser') {
          const res = await this.browser.openLiveWindow(sessionId);
          return {
            ok: true,
            message: `Opened live Chromium window for ${res.url}. Close it or click "Sync & close" to return cookies to the agent.`,
          };
        }
        if (session.targetPid !== undefined) {
          await this.desktop.act({
            sessionId,
            app: session.targetApp,
            pid: session.targetPid,
            windowId: session.targetWindowId,
            action: 'bring_to_front',
            delivery: 'foreground',
          });
          return { ok: true, message: `Brought ${session.targetApp || session.targetPid} to front` };
        }
        return { ok: false, message: 'No window target attached to session' };
      }

      case 'finish_live_window': {
        if (session.kind !== 'browser') {
          return { ok: false, message: 'Only supported for browser sessions' };
        }
        const res = await this.browser.finishLiveWindow(sessionId);
        return {
          ok: res.ok,
          message: res.ok
            ? `Synced cookies back from live window (${res.url})`
            : 'No live window open for this session',
        };
      }
    }
  }

  async resolveApproval(
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<{ ok: boolean; approval: unknown }> {
    const resolved = await this.policies.resolveApproval(approvalId, decision);
    if (!resolved) {
      throw new Error(`Approval not found: ${approvalId}`);
    }
    if (decision === 'approved_remember' && resolved.kind === 'browser_auth' && resolved.credentialId) {
      await this.vault.setAutoApprove(resolved.credentialId, true);
    }
    return { ok: true, approval: resolved };
  }

  async saveCredential(input: SaveCredentialInput) {
    if (!this.policies.isDevOriginAllowed(input.origin)) {
      await this.policies.addAllowedDevOrigin(new URL(input.origin).origin);
    }
    return this.vault.save(input);
  }

  getFastFrame(sessionId: string) {
    const s = this.sessions.get(sessionId);
    return {
      sessionId,
      status: s?.status ?? 'closed',
      url: s?.currentUrl ?? '',
      liveWindowOpen: Boolean(s?.liveWindowOpen),
      snapshot: this.sessions.getSnapshot(sessionId),
    };
  }

  async handleInteractiveInput(
    sessionId: string,
    event: InteractiveInputEvent,
    fast = false,
  ): Promise<{ ok: true; url: string; snapshot: SnapshotFrame | null }> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (session.kind === 'browser') {
      if (fast) {
        await this.browser.fastInput(sessionId, event);
        return {
          ok: true,
          url: this.browser.getCurrentUrl(sessionId) ?? session.currentUrl ?? '',
          snapshot: null,
        };
      }
      return this.browser.interactiveInput(sessionId, event);
    }

    // Desktop session click / typing / key routing via PolicyStore + FocusArbiter.
    if (event.type === 'click') {
      await this.desktop.act({
        sessionId,
        action: event.button === 'right' ? 'right_click' : 'click',
        x: event.x,
        y: event.y,
        delivery: 'auto',
      });
    } else if (event.type === 'insertText' || event.type === 'type') {
      await this.desktop.act({ sessionId, action: 'type_text', text: event.text, delivery: 'auto' });
    } else if (event.type === 'key') {
      await this.desktop.act({ sessionId, action: 'press_key', key: event.key, delivery: 'auto' });
    }
    return {
      ok: true,
      url: '',
      snapshot: this.sessions.getSnapshot(sessionId),
    };
  }

  async dispatchRpc(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    switch (method) {
      case 'observer.getState':
        return this.getObserverState(
          typeof params.sessionId === 'string' ? params.sessionId : null,
          Boolean(params.probeDesktop),
          Boolean(params.includeAllThumbnails),
          Boolean(params.includeAuthToken),
          typeof params.namespace === 'string' ? params.namespace : undefined,
        );

      case 'daemon_shutdown':
        if (this.onShutdownRequest) {
          setTimeout(() => this.onShutdownRequest?.(), 50).unref?.();
        }
        return { ok: true };

      case 'observer.control':
        return this.controlSession(
          String(params.sessionId),
          params.action as SessionControlAction,
          typeof params.profileName === 'string' ? params.profileName : undefined,
        );

      case 'observer.resolveApproval':
        return this.resolveApproval(
          String(params.approvalId),
          params.decision as ApprovalDecision,
        );

      case 'observer.saveCredential':
        return this.saveCredential(params as unknown as SaveCredentialInput);

      case 'observer.deleteCredential':
        return { ok: await this.vault.remove(String(params.id)) };

      case 'observer.managePolicy':
        return this.managePolicy(
          params.action as 'trust_app' | 'untrust_app' | 'add_origin' | 'remove_origin',
          String(params.value ?? ''),
        );

      case 'browser.interactiveInput':
        return this.handleInteractiveInput(
          String(params.sessionId),
          params as unknown as InteractiveInputEvent,
          false,
        );

      case 'browser.clipboardCopy':
        return this.browser.clipboardCopy(String(params.sessionId), {
          cut: Boolean(params.cut),
        });

      case 'browser.clipboardPaste':
        return this.browser.clipboardPaste(
          String(params.sessionId),
          String(params.text ?? ''),
        );

      case 'browser.startTrace':
        return this.browser.startTrace(String(params.sessionId), {
          screenshots: typeof params.screenshots === 'boolean' ? params.screenshots : undefined,
          snapshots: typeof params.snapshots === 'boolean' ? params.snapshots : undefined,
        });

      case 'browser.stopTrace':
        return this.browser.stopTrace(String(params.sessionId));

      case 'observer.getFrame':
        return this.getFastFrame(String(params.sessionId));

      case 'browser.startScreencast':
        await this.browser.startScreencast(String(params.sessionId));
        return { ok: true };

      case 'browser.stopScreencast':
        await this.browser.stopScreencast(String(params.sessionId));
        return { ok: true };

      case 'browser.reload':
        return this.browser.reload(String(params.sessionId));

      case 'desk.requestHandoff':
        return this.requestHandoff({
          sessionId: String(params.sessionId),
          kind: (params.kind as HandoffKind) || 'review',
          title: String(params.title || 'Action needed'),
          instructions: String(params.instructions || 'Please complete the action in the preview.'),
          wait: Boolean(params.wait),
          timeoutMs: typeof params.timeoutMs === 'number' ? params.timeoutMs : undefined,
        });

      case 'observer.resolveHandoff':
        return this.resolveHandoff({
          handoffId: String(params.handoffId),
          outcome: params.outcome === 'cancelled' ? 'cancelled' : 'completed',
          saveProfile:
            typeof params.saveProfile === 'string' ? params.saveProfile : undefined,
        });

      case 'browser.start':
        return this.browser.startSession({
          url: typeof params.url === 'string' ? params.url : undefined,
          profile: typeof params.profile === 'string' ? params.profile : undefined,
          label: typeof params.label === 'string' ? params.label : undefined,
          clientName:
            typeof params.clientName === 'string' ? params.clientName : undefined,
          namespace:
            typeof params.namespace === 'string' ? params.namespace : undefined,
          preset:
            typeof params.preset === 'string'
              ? (params.preset as DevicePreset)
              : undefined,
          viewport:
            params.viewport &&
            typeof (params.viewport as { width?: unknown }).width === 'number' &&
            typeof (params.viewport as { height?: unknown }).height === 'number'
              ? (params.viewport as { width: number; height: number })
              : undefined,
          locale: typeof params.locale === 'string' ? params.locale : undefined,
          timezoneId:
            typeof params.timezoneId === 'string' ? params.timezoneId : undefined,
          colorScheme:
            typeof params.colorScheme === 'string'
              ? (params.colorScheme as ColorScheme)
              : undefined,
          extraHeaders:
            params.extraHeaders && typeof params.extraHeaders === 'object'
              ? (params.extraHeaders as Record<string, string>)
              : undefined,
          userAgent:
            typeof params.userAgent === 'string' ? params.userAgent : undefined,
          proxy: typeof params.proxy === 'string' ? params.proxy : undefined,
        });

      case 'browser.configure':
        return this.browser.configureSession(params as unknown as ConfigureBrowserInput);

      case 'browser.inspectLayout':
        return this.browser.inspectLayout(params as unknown as InspectLayoutInput);

      case 'observer.pickElement':
        return this.browser.inspectLayout({
          sessionId: String(params.sessionId),
          x: Number(params.x),
          y: Number(params.y),
          crop: false,
          checkOverflow: false,
        });

      case 'observer.setViewport':
        return this.browser.configureSession({
          sessionId: String(params.sessionId),
          preset:
            typeof params.preset === 'string'
              ? (params.preset as DevicePreset)
              : undefined,
          viewport:
            params.viewport &&
            typeof (params.viewport as { width?: unknown }).width === 'number' &&
            typeof (params.viewport as { height?: unknown }).height === 'number'
              ? (params.viewport as { width: number; height: number })
              : undefined,
          lock: typeof params.lock === 'boolean' ? params.lock : undefined,
        });

      case 'browser.navigate':
        return this.browser.navigate(String(params.sessionId), String(params.url));

      case 'browser.snapshot':
        return this.browser.snapshot(String(params.sessionId), {
          includeImage:
            params.includeImage === undefined ? true : Boolean(params.includeImage),
          maxElements:
            typeof params.maxElements === 'number' ? params.maxElements : undefined,
        });

      case 'browser.act':
        return this.browser.act(params as unknown as BrowserActInput);

      case 'browser.authList':
        return {
          origin: typeof params.origin === 'string' ? params.origin : undefined,
          credentials: this.vault.list(
            typeof params.origin === 'string' ? params.origin : undefined,
          ),
        };

      case 'browser.authLogin':
        return this.browser.authLogin(
          String(params.sessionId),
          String(params.credentialId),
        );

      case 'browser.saveProfile':
        return {
          ok: true,
          path: await this.browser.saveProfile(
            String(params.sessionId),
            String(params.profileName),
          ),
        };

      case 'browser.close': {
        const sessionId = String(params.sessionId);
        let savedProfilePath: string | undefined;
        if (typeof params.saveProfile === 'string' && params.saveProfile.trim()) {
          savedProfilePath = await this.browser.saveProfile(
            sessionId,
            params.saveProfile.trim(),
          );
        }
        await this.browser.closeSession(sessionId);
        return { ok: true, ...(savedProfilePath ? { savedProfilePath } : {}) };
      }

      case 'desktop.listWindows':
        return this.desktop.listWindows({
          app: typeof params.app === 'string' ? params.app : undefined,
          onScreenOnly:
            typeof params.onScreenOnly === 'boolean'
              ? params.onScreenOnly
              : undefined,
        });

      case 'desktop.inspect':
        return this.desktop.inspectWindow({
          sessionId:
            typeof params.sessionId === 'string' ? params.sessionId : undefined,
          namespace:
            typeof params.namespace === 'string' ? params.namespace : undefined,
          pid: Number(params.pid),
          windowId: Number(params.windowId),
          app: typeof params.app === 'string' ? params.app : undefined,
          query: typeof params.query === 'string' ? params.query : undefined,
          maxElements:
            typeof params.maxElements === 'number' ? params.maxElements : undefined,
          timeoutMs:
            typeof params.timeoutMs === 'number' ? params.timeoutMs : undefined,
          maxDepth:
            typeof params.maxDepth === 'number' ? params.maxDepth : undefined,
          since: typeof params.since === 'string' ? params.since : undefined,
          includeScreenshot:
            typeof params.includeScreenshot === 'boolean'
              ? params.includeScreenshot
              : undefined,
        });

      case 'desktop.act':
        return this.desktop.act(params as unknown as DesktopActInput);

      case 'desktop.runSteps':
        return this.desktop.runSteps(params as unknown as DesktopRunStepsInput);

      case 'desk.status':
        return {
          daemon: {
            pid: process.pid,
            port: this.config.port,
            ...(this.version ? { version: this.version } : {}),
            ...(this.buildStamp ? { buildStamp: this.buildStamp } : {}),
            uptimeMs: Date.now() - this.startedAt,
            focusOwner: this.focusArbiter.getOwner(),
            focusQueueLength: this.focusArbiter.getQueueLength(),
          },
          desktopDriver: await this.desktop.getStatus(Boolean(params.probeDesktop)),
          sessions: this.sessions.list(
            false,
            typeof params.namespace === 'string' ? params.namespace : undefined,
          ),
          pendingApprovals: this.policies.listApprovals(false),
          profiles: await this.browser.listProfiles(),
        };

      default:
        throw new Error(`Unknown RPC method: ${method}`);
    }
  }

  async shutdown(): Promise<void> {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }
    await this.browser.shutdown();
    await this.desktop.shutdown();
  }
}
