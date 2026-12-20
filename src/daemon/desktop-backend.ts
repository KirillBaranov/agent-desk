import { access } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type {
  DesktopDriverStatus,
  SnapshotFrame,
} from '../shared/types.js';
import type { FocusArbiter } from './focus-arbiter.js';
import type { PolicyStore } from './policy-store.js';
import type { SessionManager } from './session-manager.js';

export interface DesktopBackendOptions {
  cuaDriverBin: string;
  sessions: SessionManager;
  policies: PolicyStore;
  focusArbiter: FocusArbiter;
}

export interface DesktopActInput {
  sessionId?: string;
  namespace?: string;
  app?: string;
  pid?: number;
  windowId?: number;
  action: 'click' | 'double_click' | 'right_click' | 'type_text' | 'press_key' | 'hotkey' | 'scroll' | 'set_value' | 'launch_app' | 'bring_to_front';
  elementToken?: string;
  x?: number;
  y?: number;
  text?: string;
  value?: string;
  key?: string;
  keys?: string[];
  direction?: 'up' | 'down' | 'left' | 'right';
  delivery?: 'auto' | 'background' | 'foreground';
  returnDiff?: boolean;
}

export interface DesktopRunStepsInput {
  sessionId?: string;
  namespace?: string;
  app?: string;
  pid?: number;
  windowId?: number;
  steps: Array<Record<string, unknown>>;
  delivery?: 'auto' | 'background' | 'foreground';
  observe?:
    | boolean
    | {
        since?: string | null;
        includeScreenshot?: boolean;
        maxElements?: number;
        query?: string;
      };
  delayMs?: number;
}

interface RawToolResult {
  content?: Array<{
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
  }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function extractText(res: RawToolResult): string {
  return (res.content ?? [])
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text!)
    .join('\n');
}

function extractImage(res: RawToolResult): SnapshotFrame | null {
  const img = (res.content ?? []).find(
    (c) => c.type === 'image' && typeof c.data === 'string',
  );
  if (!img || !img.data) return null;
  const mimeType =
    img.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
  const sc = res.structuredContent;
  const width =
    typeof sc?.screenshot_width === 'number'
      ? sc.screenshot_width
      : typeof sc?.width === 'number'
        ? sc.width
        : 1280;
  const height =
    typeof sc?.screenshot_height === 'number'
      ? sc.screenshot_height
      : typeof sc?.height === 'number'
        ? sc.height
        : 800;
  return {
    ts: Date.now(),
    mimeType,
    dataBase64: img.data,
    width,
    height,
  };
}

/**
 * Wraps `cua-driver mcp --legacy-mcp` with:
 * - Lazy connection and FIFO call serialization (cua-driver executes 1 call at a time)
 * - PolicyStore allowlist/denylist + remembered user approvals
 * - FocusArbiter serialization + frontmost restoration on foreground fallback
 * - Snapshot forwarding into SessionManager for live Observer preview
 */
export class DesktopBackend {
  private readonly binPath: string;
  private readonly sessions: SessionManager;
  private readonly policies: PolicyStore;
  private readonly focusArbiter: FocusArbiter;

  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  private connecting: Promise<Client> | null = null;
  private availableTools: string[] = [];
  private lastError: string | undefined;
  private cachedPerms: { accessibility?: boolean; screenRecording?: boolean } = {};
  private callChain: Promise<unknown> = Promise.resolve();

  constructor(options: DesktopBackendOptions) {
    this.binPath = options.cuaDriverBin;
    this.sessions = options.sessions;
    this.policies = options.policies;
    this.focusArbiter = options.focusArbiter;
  }

  private async isBinaryInstalled(): Promise<boolean> {
    try {
      await access(this.binPath);
      return true;
    } catch {
      return false;
    }
  }

  private async ensureClient(): Promise<Client> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const installed = await this.isBinaryInstalled();
      if (!installed) {
        const msg = `cua-driver not found at ${this.binPath}`;
        this.lastError = msg;
        throw new Error(msg);
      }

      const transport = new StdioClientTransport({
        command: this.binPath,
        args: ['mcp', '--legacy-mcp'],
        stderr: 'pipe',
      });
      const client = new Client(
        { name: 'agent-desk-hub', version: '0.1.0' },
        { capabilities: {} },
      );

      await client.connect(transport);
      const listed = await client.listTools();
      this.availableTools = listed.tools.map((t) => t.name);
      this.client = client;
      this.transport = transport;
      this.lastError = undefined;
      return client;
    })().finally(() => {
      this.connecting = null;
    });

    return this.connecting;
  }

  /**
   * Serializes every call to cua-driver because the daemon rejects concurrent
   * calls with "A call is in progress. No actions queued."
   */
  private callUpstream(
    name: string,
    args: Record<string, unknown>,
  ): Promise<RawToolResult> {
    const task = this.callChain.then(async () => {
      const client = await this.ensureClient();
      const result = (await client.callTool({
        name,
        arguments: args,
      })) as RawToolResult;
      return result;
    });
    this.callChain = task.catch(() => {});
    return task;
  }

  async getStatus(probe = false): Promise<DesktopDriverStatus> {
    if (process.platform !== 'darwin') {
      return {
        installed: false,
        platform: process.platform,
        binaryPath: this.binPath,
        connected: false,
        toolsCount: 0,
        hint: 'Desktop control requires macOS with cua-driver; isolated browser sessions work on all platforms.',
      };
    }

    const installed = await this.isBinaryInstalled();
    if (!installed) {
      return {
        installed: false,
        platform: process.platform,
        binaryPath: this.binPath,
        connected: false,
        toolsCount: 0,
        lastError: 'cua-driver binary not found',
        hint: 'Install with: curl -fsSL https://cua.ai/driver/install.sh | bash',
      };
    }

    if (probe && !this.client) {
      try {
        await this.ensureClient();
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
    }

    if (probe && this.client) {
      try {
        const perms = await this.callUpstream('check_permissions', {
          prompt: false,
        });
        const sc = perms.structuredContent;
        if (sc) {
          this.cachedPerms = {
            accessibility:
              typeof sc.accessibility === 'boolean'
                ? sc.accessibility
                : undefined,
            screenRecording:
              typeof sc.screen_recording === 'boolean'
                ? sc.screen_recording
                : undefined,
          };
        }
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
    }

    const hint =
      this.cachedPerms.accessibility === false ||
      this.cachedPerms.screenRecording === false
        ? 'Grant Accessibility and Screen Recording in System Settings via: cua-driver permissions grant'
        : undefined;

    return {
      installed: true,
      platform: process.platform,
      binaryPath: this.binPath,
      connected: Boolean(this.client),
      accessibility: this.cachedPerms.accessibility,
      screenRecording: this.cachedPerms.screenRecording,
      toolsCount: this.availableTools.length,
      lastError: this.lastError,
      hint,
    };
  }

  async listWindows(params: { app?: string; onScreenOnly?: boolean } = {}): Promise<{
    text: string;
    windows: unknown;
  }> {
    const args: Record<string, unknown> = {};
    if (params.app) args.app = params.app;
    if (params.onScreenOnly !== undefined) {
      args.on_screen_only = params.onScreenOnly;
    }
    const res = await this.callUpstream('list_windows', args);
    return {
      text: extractText(res),
      windows: res.structuredContent ?? null,
    };
  }

  private filterTreeMarkdown(
    fullText: string,
    query: string,
  ): { matched: number; text: string } {
    const terms = query
      .split('|')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (terms.length === 0) return { matched: 0, text: fullText };

    const lines = fullText.split('\n');
    const headerLines: string[] = [];
    const treeLines: Array<{ idx: number; indent: number; raw: string }> = [];

    let inTree = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const m = line.match(/^(\s*)-\s/);
      if (m) {
        inTree = true;
        treeLines.push({ idx: i, indent: m[1].length, raw: line });
      } else if (!inTree) {
        headerLines.push(line);
      }
    }

    const keepIndices = new Set<number>();
    const stack: Array<{ idx: number; indent: number }> = [];
    let matched = 0;

    for (const entry of treeLines) {
      while (stack.length > 0 && stack[stack.length - 1].indent >= entry.indent) {
        stack.pop();
      }
      const lower = entry.raw.toLowerCase();
      if (terms.some((term) => lower.includes(term))) {
        matched += 1;
        for (const anc of stack) keepIndices.add(anc.idx);
        keepIndices.add(entry.idx);
      }
      stack.push({ idx: entry.idx, indent: entry.indent });
    }

    if (matched === 0) {
      return { matched: 0, text: fullText };
    }

    const filteredBody = treeLines
      .filter((e) => keepIndices.has(e.idx))
      .map((e) => e.raw);

    return {
      matched,
      text: [
        ...headerLines,
        `[agent-desk fallback filter: ${matched} row(s) matched "${query}" including placeholder/help/attributes]`,
        ...filteredBody,
      ].join('\n'),
    };
  }

  /**
   * Non-invalidating screenshot refresh for the Observer preview UI.
   * Keeps existing element_tokens intact and skips expensive AX tree walks.
   */
  private async refreshPreview(
    sessionId: string,
    pid: number,
    windowId: number,
  ): Promise<void> {
    const res = await this.callUpstream('get_window_state', {
      pid,
      window_id: windowId,
      session: sessionId,
      include_accessibility_tree: false,
      include_screenshot: true,
      display_only: true,
      screenshot_format: 'jpeg',
      screenshot_quality: 85,
      max_image_dimension: 1600,
    });
    const frame = extractImage(res);
    if (frame) {
      this.sessions.setSnapshot(sessionId, frame);
    }
  }

  async inspectWindow(params: {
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
    includeTree?: boolean;
    displayOnly?: boolean;
  }): Promise<{
    sessionId: string;
    text: string;
    structured: Record<string, unknown> | null;
    snapshot: SnapshotFrame | null;
  }> {
    let sessionId = params.sessionId;
    if (!sessionId || !this.sessions.get(sessionId)) {
      const created = this.sessions.create({
        kind: 'desktop',
        label: params.app || `Window ${params.windowId}`,
        clientName: 'mcp-client',
        namespace: params.namespace,
        targetApp: params.app,
        targetPid: params.pid,
        targetWindowId: params.windowId,
      });
      sessionId = created.id;
    } else {
      this.sessions.update(sessionId, {
        ...(params.app ? { targetApp: params.app } : {}),
        targetPid: params.pid,
        targetWindowId: params.windowId,
      });
    }

    const includeScreenshot = params.includeScreenshot ?? true;
    const includeTree = params.includeTree ?? true;
    const effectiveTimeoutMs =
      params.timeoutMs ?? (params.query ? 2000 : undefined);

    const buildArgs = (overrides: {
      timeoutMs?: number;
      maxDepth?: number;
      includeQuery?: boolean;
    }): Record<string, unknown> => {
      const args: Record<string, unknown> = {
        pid: params.pid,
        window_id: params.windowId,
        session: sessionId,
        include_screenshot: includeScreenshot,
        include_accessibility_tree: includeTree,
      };
      if (includeScreenshot) {
        args.screenshot_format = 'jpeg';
        args.screenshot_quality = 85;
        args.max_image_dimension = 1600;
      }
      if (params.displayOnly) args.display_only = true;
      if (overrides.includeQuery !== false && params.query) {
        args.query = params.query;
      }
      if (params.maxElements) args.max_elements = params.maxElements;
      if (params.since) args.since = params.since;
      if (overrides.timeoutMs !== undefined) args.timeout_ms = overrides.timeoutMs;
      if (overrides.maxDepth !== undefined) args.max_depth = overrides.maxDepth;
      return args;
    };

    let res = await this.callUpstream(
      'get_window_state',
      buildArgs({ timeoutMs: effectiveTimeoutMs, maxDepth: params.maxDepth }),
    );
    let text = extractText(res);

    // cua-driver's native `query` ignores attributes like placeholder="..." and
    // help="...", and deep table rows can exhaust the walk budget before the
    // toolbar. Fall back to ONE fast shallow read without upstream query and
    // filter the full markdown rows (preserving ancestors + snapshot tokens).
    if (
      params.query &&
      includeTree &&
      !res.isError &&
      /\b0 of \d+ elements match/i.test(text)
    ) {
      const shallowRes = await this.callUpstream(
        'get_window_state',
        buildArgs({
          timeoutMs: params.timeoutMs ?? 2500,
          maxDepth: params.maxDepth ?? 4,
          includeQuery: false,
        }),
      );
      if (!shallowRes.isError) {
        const shallowText = extractText(shallowRes);
        const filtered = this.filterTreeMarkdown(shallowText, params.query);
        if (filtered.matched > 0) {
          res = shallowRes;
          text = filtered.text;
        }
      }
    }

    const frame = includeScreenshot ? extractImage(res) : null;
    if (frame) {
      this.sessions.setSnapshot(sessionId, frame);
    }

    const summarySuffix = [
      params.query ? `query="${params.query}"` : '',
      params.since ? `since=${params.since}` : '',
    ]
      .filter(Boolean)
      .join(' ');

    this.sessions.recordAction(sessionId, {
      tool: 'desktop_inspect',
      summary: `Inspect ${params.app || `pid:${params.pid}`} win:${params.windowId}${summarySuffix ? ` (${summarySuffix})` : ''}`,
      delivery: 'background',
      ok: !res.isError,
      error: res.isError ? text : undefined,
    });

    return {
      sessionId,
      text,
      structured: res.structuredContent ?? null,
      snapshot: frame,
    };
  }

  private async ensureDesktopPolicy(
    sessionId: string,
    targetApp: string,
    actionLabel: string,
  ): Promise<void> {
    if (this.policies.isAppDenied(targetApp)) {
      throw new Error(
        `App "${targetApp}" is blocked by deniedApps policy in Agent Desk.`,
      );
    }
    if (this.policies.isAppTrusted(targetApp)) {
      return;
    }

    this.sessions.setStatus(sessionId, 'waiting_approval');
    const decision = await this.policies.requestApproval({
      sessionId,
      kind: 'desktop_app',
      target: targetApp,
      reason: `Allow agent to run "${actionLabel}" in "${targetApp}"`,
    });
    this.sessions.setStatus(sessionId, 'running');

    if (decision === 'denied') {
      throw new Error(`User denied desktop access to "${targetApp}"`);
    }
  }

  async act(input: DesktopActInput): Promise<{
    sessionId: string;
    delivery: 'background' | 'foreground' | 'ax';
    ok: boolean;
    text: string;
    structured: Record<string, unknown> | null;
  }> {
    let sessionId = input.sessionId;
    if (!sessionId || !this.sessions.get(sessionId)) {
      const created = this.sessions.create({
        kind: 'desktop',
        label: input.app || `Desktop ${input.pid ?? ''}`.trim(),
        clientName: 'mcp-client',
        namespace: input.namespace,
        targetApp: input.app,
        targetPid: input.pid,
        targetWindowId: input.windowId,
      });
      sessionId = created.id;
    }

    const session = this.sessions.get(sessionId)!;
    if (session.status === 'paused') {
      throw new Error(
        `Session ${sessionId} is paused by the user. Wait for resume in the Observer.`,
      );
    }

    const targetApp = input.app || session.targetApp || (input.pid ? `pid:${input.pid}` : 'unknown-app');
    await this.ensureDesktopPolicy(sessionId, targetApp, input.action);

    const pid = input.pid ?? session.targetPid;
    const windowId = input.windowId ?? session.targetWindowId;

    const buildUpstreamCall = (mode: 'background' | 'foreground'): { tool: string; args: Record<string, unknown> } => {
      switch (input.action) {
        case 'launch_app':
          return {
            tool: 'launch_app',
            args: {
              name: targetApp,
              session: sessionId,
            },
          };
        case 'bring_to_front':
          return {
            tool: 'bring_to_front',
            args: {
              pid,
              ...(windowId !== undefined ? { window_id: windowId } : {}),
              session: sessionId,
            },
          };
        case 'click':
        case 'double_click':
        case 'right_click':
          return {
            tool: input.action,
            args: {
              ...(input.elementToken ? { element_token: input.elementToken } : {}),
              ...(pid !== undefined ? { pid } : {}),
              ...(windowId !== undefined ? { window_id: windowId } : {}),
              ...(input.x !== undefined ? { x: input.x } : {}),
              ...(input.y !== undefined ? { y: input.y } : {}),
              delivery_mode: mode,
              session: sessionId,
            },
          };
        case 'type_text':
          return {
            tool: 'type_text',
            args: {
              text: input.text ?? '',
              ...(input.elementToken ? { element_token: input.elementToken } : {}),
              ...(pid !== undefined ? { pid } : {}),
              ...(windowId !== undefined ? { window_id: windowId } : {}),
              delivery_mode: mode,
              session: sessionId,
            },
          };
        case 'set_value':
          return {
            tool: 'set_value',
            args: {
              value: input.value ?? '',
              ...(input.elementToken ? { element_token: input.elementToken } : {}),
              ...(pid !== undefined ? { pid } : {}),
              ...(windowId !== undefined ? { window_id: windowId } : {}),
              session: sessionId,
            },
          };
        case 'press_key':
          return {
            tool: 'press_key',
            args: {
              key: input.key ?? '',
              ...(input.elementToken ? { element_token: input.elementToken } : {}),
              ...(pid !== undefined ? { pid } : {}),
              ...(windowId !== undefined ? { window_id: windowId } : {}),
              delivery_mode: mode,
              session: sessionId,
            },
          };
        case 'hotkey':
          return {
            tool: 'hotkey',
            args: {
              keys: input.keys ?? [],
              ...(pid !== undefined ? { pid } : {}),
              ...(windowId !== undefined ? { window_id: windowId } : {}),
              delivery_mode: mode,
              session: sessionId,
            },
          };
        case 'scroll':
          return {
            tool: 'scroll',
            args: {
              direction: input.direction ?? 'down',
              ...(input.elementToken ? { element_token: input.elementToken } : {}),
              ...(pid !== undefined ? { pid } : {}),
              ...(windowId !== undefined ? { window_id: windowId } : {}),
              ...(input.x !== undefined ? { x: input.x } : {}),
              ...(input.y !== undefined ? { y: input.y } : {}),
              delivery_mode: mode,
              session: sessionId,
            },
          };
      }
    };

    const requested = input.delivery ?? 'auto';
    let usedDelivery: 'background' | 'foreground' | 'ax' =
      input.action === 'set_value' || (input.action === 'click' && input.elementToken)
        ? 'ax'
        : requested === 'foreground' || input.action === 'bring_to_front'
          ? 'foreground'
          : 'background';

    let res: RawToolResult;
    if (requested === 'foreground' || input.action === 'bring_to_front') {
      const call = buildUpstreamCall('foreground');
      res = await this.focusArbiter.withFocusLease(sessionId, () =>
        this.callUpstream(call.tool, call.args),
      );
      usedDelivery = 'foreground';
    } else {
      const bgCall = buildUpstreamCall('background');
      res = await this.callUpstream(bgCall.tool, bgCall.args);

      const errText = res.isError ? extractText(res).toLowerCase() : '';
      const shouldFallback =
        requested === 'auto' &&
        res.isError &&
        windowId !== undefined &&
        (errText.includes('background') ||
          errText.includes('foreground') ||
          errText.includes('unverifiable') ||
          errText.includes('focus'));

      if (shouldFallback) {
        const fgCall = buildUpstreamCall('foreground');
        res = await this.focusArbiter.withFocusLease(sessionId, () =>
          this.callUpstream(fgCall.tool, fgCall.args),
        );
        usedDelivery = 'foreground';
      }
    }

    const text = extractText(res);
    this.sessions.recordAction(sessionId, {
      tool: `desktop_act:${input.action}`,
      summary: `${input.action} on ${targetApp}${input.elementToken ? ` (${input.elementToken})` : ''}`,
      delivery: usedDelivery,
      ok: !res.isError,
      error: res.isError ? text : undefined,
      marker:
        input.x !== undefined && input.y !== undefined
          ? { x: input.x, y: input.y }
          : undefined,
    });

    let diffText = '';
    if (pid !== undefined && windowId !== undefined) {
      if (input.returnDiff) {
        try {
          const diffRes = await this.callUpstream('get_window_state', {
            pid,
            window_id: windowId,
            session: sessionId,
            since: 'latest',
            include_screenshot: false,
            include_accessibility_tree: true,
          });
          diffText = extractText(diffRes);
        } catch {
          // Non-fatal; action already ran.
        }
      }
      // Lightweight display_only screenshot keeps existing element_tokens valid.
      await this.refreshPreview(sessionId, pid, windowId).catch(() => {});
    }

    return {
      sessionId,
      delivery: usedDelivery,
      ok: !res.isError,
      text: diffText ? `${text}\n\n--- AX diff ---\n${diffText}` : text,
      structured: res.structuredContent ?? null,
    };
  }

  /**
   * Executes a multi-step batch via cua-driver's `run_steps` in ONE round-trip,
   * respecting PolicyStore trust/deny checks and FocusArbiter when foreground
   * delivery is requested.
   */
  async runSteps(input: DesktopRunStepsInput): Promise<{
    sessionId: string;
    delivery: 'background' | 'foreground';
    ok: boolean;
    text: string;
    structured: Record<string, unknown> | null;
  }> {
    let sessionId = input.sessionId;
    if (!sessionId || !this.sessions.get(sessionId)) {
      const created = this.sessions.create({
        kind: 'desktop',
        label: input.app || `Desktop ${input.pid ?? ''}`.trim(),
        clientName: 'mcp-client',
        namespace: input.namespace,
        targetApp: input.app,
        targetPid: input.pid,
        targetWindowId: input.windowId,
      });
      sessionId = created.id;
    }

    const session = this.sessions.get(sessionId)!;
    if (session.status === 'paused') {
      throw new Error(
        `Session ${sessionId} is paused by the user. Wait for resume in the Observer.`,
      );
    }

    const targetApp =
      input.app ||
      session.targetApp ||
      (input.pid ? `pid:${input.pid}` : 'unknown-app');
    await this.ensureDesktopPolicy(sessionId, targetApp, `run_steps (${input.steps.length})`);

    const pid = input.pid ?? session.targetPid;
    const windowId = input.windowId ?? session.targetWindowId;
    const requested = input.delivery ?? 'auto';

    const upstreamArgs: Record<string, unknown> = {
      steps: input.steps,
      session: sessionId,
      delivery_mode: requested === 'foreground' ? 'foreground' : 'background',
      foreground_fallback: requested === 'auto',
    };
    if (input.app) upstreamArgs.app = input.app;
    if (pid !== undefined) upstreamArgs.pid = pid;
    if (windowId !== undefined) upstreamArgs.window_id = windowId;
    if (input.delayMs !== undefined) upstreamArgs.delay_ms = input.delayMs;

    if (input.observe === true) {
      upstreamArgs.observe = { since: 'latest', include_screenshot: false };
    } else if (input.observe && typeof input.observe === 'object') {
      const obs: Record<string, unknown> = {};
      if (input.observe.since !== undefined) obs.since = input.observe.since;
      if (input.observe.includeScreenshot !== undefined) {
        obs.include_screenshot = input.observe.includeScreenshot;
      }
      if (input.observe.maxElements !== undefined) {
        obs.max_elements = input.observe.maxElements;
      }
      if (input.observe.query !== undefined) obs.query = input.observe.query;
      upstreamArgs.observe = obs;
    }

    const res =
      requested === 'foreground'
        ? await this.focusArbiter.withFocusLease(sessionId, () =>
            this.callUpstream('run_steps', upstreamArgs),
          )
        : await this.callUpstream('run_steps', upstreamArgs);

    const text = extractText(res);
    const usedDelivery: 'background' | 'foreground' =
      requested === 'foreground' ? 'foreground' : 'background';

    this.sessions.recordAction(sessionId, {
      tool: 'desktop_run_steps',
      summary: `run_steps (${input.steps.length}) on ${targetApp}`,
      delivery: usedDelivery,
      ok: !res.isError,
      error: res.isError ? text : undefined,
    });

    if (pid !== undefined && windowId !== undefined) {
      await this.refreshPreview(sessionId, pid, windowId).catch(() => {});
    }

    return {
      sessionId,
      delivery: usedDelivery,
      ok: !res.isError,
      text,
      structured: res.structuredContent ?? null,
    };
  }

  async shutdown(): Promise<void> {
    if (this.client) {
      await this.client.close().catch(() => {});
      this.client = null;
    }
    if (this.transport) {
      await this.transport.close().catch(() => {});
      this.transport = null;
    }
  }
}
