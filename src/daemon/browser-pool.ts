import { access, chmod, mkdir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Frame, type Page } from 'playwright';
import type {
  BrowserElementRef,
  BrowserSnapshotResult,
  BrowserTabInfo,
  ClickMarker,
  ColorScheme,
  ConsoleErrorEntry,
  DevicePreset,
  DownloadEntry,
  InteractiveInputEvent,
  LayoutAuditResult,
  LayoutElementInfo,
  NetworkErrorEntry,
  SessionInfo,
  SnapshotFrame,
  StreamMode,
} from '../shared/types.js';

export interface BinaryFramePacket {
  width: number;
  height: number;
  ts: number;
  mimeType: 'image/jpeg';
  bytes: Buffer;
}

interface BinaryViewerHandle {
  mode: StreamMode;
  send: (pkt: BinaryFramePacket) => void;
}
import type { KeychainVault } from './keychain-vault.js';
import type { PolicyStore } from './policy-store.js';
import type { SessionManager } from './session-manager.js';

const MAX_CONSOLE_ERRORS = 40;
const MAX_NETWORK_ERRORS = 40;
const MAX_DOWNLOADS = 20;
const REFRESH_INTERVAL_MS = 2500;

export const DEVICE_PRESETS: Record<
  DevicePreset,
  {
    width: number;
    height: number;
    deviceScaleFactor: number;
    isMobile: boolean;
    hasTouch: boolean;
    userAgent?: string;
  }
> = {
  mobile: {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  },
  tablet: {
    width: 768,
    height: 1024,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  },
  desktop: {
    width: 1440,
    height: 900,
    deviceScaleFactor: 2,
    isMobile: false,
    hasTouch: false,
  },
};

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-auth-token',
]);

function formatMaskedHeaders(headers?: Record<string, string>): string {
  if (!headers) return '';
  const keys = Object.keys(headers);
  if (keys.length === 0) return '';
  return keys
    .map((k) => `${k}: ${SENSITIVE_HEADERS.has(k.toLowerCase()) ? '***' : headers[k].slice(0, 40)}`)
    .join(', ');
}

interface LiveWindowHandle {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  lastState: Awaited<ReturnType<BrowserContext['storageState']>>;
  lastUrl: string;
  syncTimer: NodeJS.Timeout;
  finishing: boolean;
}

interface BrowserSessionState {
  id: string;
  context: BrowserContext;
  pages: Page[];
  activePageIndex: number;
  page: Page;
  profile: string;
  viewport: { width: number; height: number };
  locale?: string;
  timezoneId?: string;
  colorScheme?: ColorScheme;
  extraHeaders?: Record<string, string>;
  userAgent?: string;
  deviceScaleFactor?: number;
  isMobile?: boolean;
  hasTouch?: boolean;
  effectiveProxy?: { server: string; bypass?: string };
  consoleErrors: ConsoleErrorEntry[];
  networkErrors: NetworkErrorEntry[];
  downloads: DownloadEntry[];
  refTargets: Map<string, { frame: Frame; selector: string }>;
  lastMarker?: ClickMarker;
  refreshTimer?: NodeJS.Timeout;
  refreshing: boolean;
  cdpSession?: CDPSession;
  cdpSessionPage?: Page;
  cdpScreencastAttached?: boolean;
  mouseButtonsMask: number;
  lastMousePos: { x: number; y: number };
  lastHumanMetaEmitTs: number;
  previewViewers: number;
  interactiveViewers: number;
  streamMode: StreamMode | null;
  binaryListeners: Set<BinaryViewerHandle>;
  screencastFallbackTimer?: NodeJS.Timeout;
  lastFrameEmitTs: number;
  lastBinaryEmitTs: number;
  lastPreviewSnapshotTs: number;
  tracingActive: boolean;
  liveWindow?: LiveWindowHandle;
}

export interface BrowserPoolOptions {
  profilesDir: string;
  downloadsDir?: string;
  tracesDir?: string;
  sessions: SessionManager;
  policies: PolicyStore;
  vault: KeychainVault;
  proxy?: { server: string; bypass?: string };
}

export interface StartBrowserSessionInput {
  url?: string;
  profile?: string;
  label?: string;
  clientName?: string;
  namespace?: string;
  preset?: DevicePreset;
  viewport?: { width: number; height: number };
  locale?: string;
  timezoneId?: string;
  colorScheme?: ColorScheme;
  extraHeaders?: Record<string, string>;
  userAgent?: string;
  proxy?: string;
}

export interface ConfigureBrowserInput {
  sessionId: string;
  preset?: DevicePreset;
  viewport?: { width: number; height: number };
  lock?: boolean;
  colorScheme?: ColorScheme;
  extraHeaders?: Record<string, string>;
  reload?: boolean;
}

export interface InspectLayoutInput {
  sessionId: string;
  selector?: string;
  ref?: string;
  x?: number;
  y?: number;
  crop?: boolean;
  checkOverflow?: boolean;
}

export type BrowserActInput =
  | {
      sessionId: string;
      action: 'click';
      ref?: string;
      selector?: string;
    }
  | {
      sessionId: string;
      action: 'fill';
      ref?: string;
      selector?: string;
      value: string;
    }
  | {
      sessionId: string;
      action: 'press';
      ref?: string;
      selector?: string;
      key: string;
    }
  | {
      sessionId: string;
      action: 'select';
      ref?: string;
      selector?: string;
      value: string;
    }
  | {
      sessionId: string;
      action: 'scroll';
      direction: 'up' | 'down' | 'left' | 'right';
      amount?: number;
    }
  | {
      sessionId: string;
      action: 'wait_for';
      selector?: string;
      text?: string;
      timeoutMs?: number;
    }
  | {
      sessionId: string;
      action: 'upload';
      ref?: string;
      selector?: string;
      files: string[];
    }
  | {
      sessionId: string;
      action: 'drag';
      ref?: string;
      selector?: string;
      targetRef?: string;
      targetSelector?: string;
    }
  | {
      sessionId: string;
      action: 'eval';
      expression: string;
    }
  | {
      sessionId: string;
      action: 'switch_tab';
      tabIndex: number;
    };

function sanitizeProfileName(name: string): string {
  const cleaned = name.trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned || cleaned === 'ephemeral') {
    throw new Error('Profile name must contain alphanumeric characters and cannot be "ephemeral"');
  }
  return cleaned;
}

const EDITING_SHORTCUT_SUFFIXES = new Set([
  'a',
  'c',
  'v',
  'x',
  'z',
  'y',
  'Shift+z',
  'ArrowLeft',
  'ArrowRight',
  'Backspace',
]);

function normalizeShortcutKey(key: string): string {
  const isDarwin = process.platform === 'darwin';
  const match = key.match(/^(Control|Ctrl|Meta)\+(.+)$/);
  if (!match) return key;
  const [, rawMod, rest] = match;
  if (!EDITING_SHORTCUT_SUFFIXES.has(rest)) return key;
  const targetMod = isDarwin ? 'Meta' : 'Control';
  if (rawMod === targetMod) return key;
  return `${targetMod}+${rest}`;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export class BrowserPool {
  private readonly profilesDir: string;
  private readonly downloadsDir: string;
  private readonly tracesDir: string;
  private readonly sessions: SessionManager;
  private readonly policies: PolicyStore;
  private readonly vault: KeychainVault;
  private readonly defaultProxy?: { server: string; bypass?: string };

  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  private states = new Map<string, BrowserSessionState>();

  constructor(options: BrowserPoolOptions) {
    this.profilesDir = options.profilesDir;
    this.downloadsDir = options.downloadsDir ?? join(options.profilesDir, '..', 'downloads');
    this.tracesDir = options.tracesDir ?? join(options.profilesDir, '..', 'traces');
    this.sessions = options.sessions;
    this.policies = options.policies;
    this.vault = options.vault;
    this.defaultProxy = options.proxy;
  }

  private attachPageListeners(state: BrowserSessionState, targetPage: Page): void {
    targetPage.on('console', (msg) => {
      if (msg.type() === 'error') {
        state.consoleErrors.push({
          ts: Date.now(),
          type: 'console',
          text: msg.text().slice(0, 400),
        });
        if (state.consoleErrors.length > MAX_CONSOLE_ERRORS) {
          state.consoleErrors.splice(0, state.consoleErrors.length - MAX_CONSOLE_ERRORS);
        }
      }
    });
    targetPage.on('pageerror', (err) => {
      state.consoleErrors.push({
        ts: Date.now(),
        type: 'pageerror',
        text: err.message.slice(0, 400),
      });
      if (state.consoleErrors.length > MAX_CONSOLE_ERRORS) {
        state.consoleErrors.splice(0, state.consoleErrors.length - MAX_CONSOLE_ERRORS);
      }
    });
    targetPage.on('response', (resp) => {
      if (resp.status() >= 400) {
        state.networkErrors.push({
          ts: Date.now(),
          status: resp.status(),
          method: resp.request().method(),
          url: resp.url().slice(0, 240),
        });
        if (state.networkErrors.length > MAX_NETWORK_ERRORS) {
          state.networkErrors.splice(0, state.networkErrors.length - MAX_NETWORK_ERRORS);
        }
      }
    });
    targetPage.on('download', (download) => {
      const id = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const rawName = download.suggestedFilename() || 'download.bin';
      const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'download.bin';
      const targetDir = join(this.downloadsDir, state.id);
      const outPath = join(targetDir, `${Date.now()}-${safeName}`);
      const url = download.url().slice(0, 240);
      void (async () => {
        try {
          await mkdir(targetDir, { recursive: true, mode: 0o700 });
          await download.saveAs(outPath);
          await chmod(outPath, 0o600).catch(() => {});
          const st = await stat(outPath).catch(() => null);
          state.downloads.push({
            id,
            filename: rawName,
            path: outPath,
            url,
            sizeBytes: st?.size ?? 0,
            ts: Date.now(),
          });
          if (state.downloads.length > MAX_DOWNLOADS) {
            state.downloads.splice(0, state.downloads.length - MAX_DOWNLOADS);
          }
          this.sessions.recordAction(state.id, {
            tool: 'browser:download',
            summary: `Downloaded ${rawName} (${st?.size ?? 0} bytes)`,
            delivery: 'headless',
            ok: true,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          state.downloads.push({
            id,
            filename: rawName,
            path: outPath,
            url,
            sizeBytes: 0,
            ts: Date.now(),
            error: msg,
          });
          if (state.downloads.length > MAX_DOWNLOADS) {
            state.downloads.splice(0, state.downloads.length - MAX_DOWNLOADS);
          }
          this.sessions.recordAction(state.id, {
            tool: 'browser:download',
            summary: `Download failed: ${rawName}`,
            delivery: 'headless',
            ok: false,
            error: msg,
          });
        }
      })();
    });
  }

  private syncActivePage(state: BrowserSessionState): void {
    state.pages = state.pages.filter((p) => !p.isClosed());
    if (state.pages.length === 0) return;
    if (state.activePageIndex >= state.pages.length) {
      state.activePageIndex = state.pages.length - 1;
    }
    if (state.activePageIndex < 0) {
      state.activePageIndex = 0;
    }
    state.page = state.pages[state.activePageIndex];
  }

  private async listTabs(state: BrowserSessionState): Promise<BrowserTabInfo[]> {
    this.syncActivePage(state);
    const tabs: BrowserTabInfo[] = [];
    for (let i = 0; i < state.pages.length; i += 1) {
      const p = state.pages[i];
      let title = '';
      try {
        title = await p.title();
      } catch {
        // Page may be navigating.
      }
      tabs.push({
        index: i,
        url: p.url(),
        title,
        active: i === state.activePageIndex,
      });
    }
    return tabs;
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) {
      return this.browser;
    }
    if (this.launching) {
      return this.launching;
    }
    const baseArgs = [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--force-device-scale-factor=2',
    ];
    const useMetal = process.platform === 'darwin' && process.env.CI !== 'true';
    const launchWith = (args: string[]) =>
      chromium.launch({ headless: true, args });

    this.launching = (
      useMetal
        ? launchWith([
            ...baseArgs,
            '--use-gl=angle',
            '--use-angle=metal',
            '--enable-gpu-rasterization',
            '--ignore-gpu-blocklist',
          ]).catch(() => launchWith(baseArgs))
        : launchWith(baseArgs)
    )
      .then((b) => {
        this.browser = b;
        b.on('disconnected', () => {
          this.browser = null;
        });
        return b;
      })
      .finally(() => {
        this.launching = null;
      });
    return this.launching;
  }

  async listProfiles(): Promise<string[]> {
    try {
      const files = await readdir(this.profilesDir);
      return files
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.slice(0, -5))
        .sort();
    } catch {
      return [];
    }
  }

  private getState(sessionId: string): BrowserSessionState {
    const state = this.states.get(sessionId);
    if (!state) {
      throw new Error(`Browser session not found or closed: ${sessionId}`);
    }
    return state;
  }

  private ensureNotPaused(sessionId: string): void {
    const info = this.sessions.get(sessionId);
    if (!info) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (info.status === 'paused') {
      throw new Error(
        `Session ${sessionId} is paused by the user. Wait for resume in the Observer.`,
      );
    }
    if (info.status === 'closed') {
      throw new Error(`Session ${sessionId} is closed.`);
    }
  }

  async startSession(input: StartBrowserSessionInput = {}): Promise<{
    session: SessionInfo;
    snapshot: BrowserSnapshotResult;
  }> {
    const browser = await this.ensureBrowser();
    const presetCfg = input.preset ? DEVICE_PRESETS[input.preset] : undefined;
    const viewport = input.viewport ?? (presetCfg ? { width: presetCfg.width, height: presetCfg.height } : { width: 1280, height: 800 });
    const profile = input.profile?.trim() || 'ephemeral';

    let storageStatePath: string | undefined;
    if (profile !== 'ephemeral') {
      const safeName = sanitizeProfileName(profile);
      const candidate = join(this.profilesDir, `${safeName}.json`);
      if (await fileExists(candidate)) {
        storageStatePath = candidate;
      }
    }

    const effectiveProxy = input.proxy?.trim()
      ? { server: input.proxy.trim(), bypass: this.defaultProxy?.bypass }
      : this.defaultProxy;

    const deviceScaleFactor = presetCfg?.deviceScaleFactor ?? 2;

    const context = await browser.newContext({
      viewport,
      deviceScaleFactor,
      acceptDownloads: true,
      ...(effectiveProxy ? { proxy: effectiveProxy } : {}),
      ...(presetCfg
        ? {
            isMobile: presetCfg.isMobile,
            hasTouch: presetCfg.hasTouch,
          }
        : {}),
      ...(input.userAgent || presetCfg?.userAgent
        ? { userAgent: input.userAgent || presetCfg?.userAgent }
        : {}),
      ...(input.locale ? { locale: input.locale } : {}),
      ...(input.timezoneId ? { timezoneId: input.timezoneId } : {}),
      ...(input.colorScheme ? { colorScheme: input.colorScheme } : {}),
      ...(input.extraHeaders && Object.keys(input.extraHeaders).length > 0
        ? { extraHTTPHeaders: input.extraHeaders }
        : {}),
      ...(storageStatePath ? { storageState: storageStatePath } : {}),
    });
    const page = await context.newPage();

    const session = this.sessions.create({
      kind: 'browser',
      label: input.label,
      clientName: input.clientName,
      namespace: input.namespace,
      profile,
      currentUrl: input.url || 'about:blank',
    });
    const viewportLocked = Boolean(input.preset || input.viewport);
    this.sessions.update(session.id, {
      viewport,
      viewportLocked,
      ...(input.locale ? { locale: input.locale } : {}),
      ...(input.colorScheme ? { colorScheme: input.colorScheme } : {}),
    });

    const state: BrowserSessionState = {
      id: session.id,
      context,
      pages: [page],
      activePageIndex: 0,
      page,
      profile,
      viewport,
      locale: input.locale,
      timezoneId: input.timezoneId,
      colorScheme: input.colorScheme,
      extraHeaders: input.extraHeaders,
      userAgent: input.userAgent || presetCfg?.userAgent,
      deviceScaleFactor,
      isMobile: presetCfg?.isMobile,
      hasTouch: presetCfg?.hasTouch,
      effectiveProxy,
      consoleErrors: [],
      networkErrors: [],
      downloads: [],
      refTargets: new Map(),
      refreshing: false,
      mouseButtonsMask: 0,
      lastMousePos: { x: Math.round(viewport.width / 2), y: Math.round(viewport.height / 2) },
      lastHumanMetaEmitTs: 0,
      previewViewers: 0,
      interactiveViewers: 0,
      streamMode: null,
      binaryListeners: new Set(),
      lastFrameEmitTs: 0,
      lastBinaryEmitTs: 0,
      lastPreviewSnapshotTs: 0,
      tracingActive: false,
    };
    this.states.set(session.id, state);
    this.attachPageListeners(state, page);

    // Track OAuth popups and target="_blank" tabs automatically.
    context.on('page', (popup) => this.attachPopupHandlers(state, popup));

    const metaParts = [
      `profile: ${profile}`,
      `${viewport.width}x${viewport.height}`,
      input.locale ? `locale=${input.locale}` : '',
      input.colorScheme ? `scheme=${input.colorScheme}` : '',
      input.extraHeaders ? `headers=[${formatMaskedHeaders(input.extraHeaders)}]` : '',
    ]
      .filter(Boolean)
      .join(', ');

    if (input.url) {
      try {
        await page.goto(input.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        this.sessions.recordAction(session.id, {
          tool: 'browser_session_start',
          summary: `Opened ${input.url} (${metaParts})`,
          delivery: 'headless',
          ok: true,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sessions.recordAction(session.id, {
          tool: 'browser_session_start',
          summary: `Failed to open ${input.url}`,
          delivery: 'headless',
          ok: false,
          error: msg,
        });
        this.states.delete(session.id);
        await context.close().catch(() => {});
        this.sessions.setStatus(session.id, 'closed', msg);
        throw err;
      }
    } else {
      this.sessions.recordAction(session.id, {
        tool: 'browser_session_start',
        summary: `Started session (${metaParts})`,
        delivery: 'headless',
        ok: true,
      });
    }

    const snap = await this.snapshot(session.id, { includeImage: true });
    this.startRefreshLoop(state);

    return {
      session: this.sessions.get(session.id)!,
      snapshot: snap,
    };
  }

  private startRefreshLoop(state: BrowserSessionState): void {
    state.refreshTimer = setInterval(() => {
      if (state.refreshing) return;
      const info = this.sessions.get(state.id);
      if (!info || info.status === 'closed' || info.status === 'paused') return;
      if (state.page.isClosed()) return;
      state.refreshing = true;
      void this.captureFrame(state)
        .then((frame) => {
          if (frame) this.sessions.setSnapshot(state.id, frame);
        })
        .catch(() => {
          // Ignore transient capture errors during navigation.
        })
        .finally(() => {
          state.refreshing = false;
        });
    }, REFRESH_INTERVAL_MS);
    state.refreshTimer.unref?.();
  }

  private async captureFrame(state: BrowserSessionState): Promise<SnapshotFrame | null> {
    if (state.page.isClosed()) return null;
    const buffer = await state.page.screenshot({
      type: 'jpeg',
      quality: 90,
      animations: 'allow',
    });
    return {
      ts: Date.now(),
      mimeType: 'image/jpeg',
      dataBase64: buffer.toString('base64'),
      width: state.viewport.width,
      height: state.viewport.height,
      marker: state.lastMarker,
    };
  }

  async navigate(sessionId: string, url: string): Promise<BrowserSnapshotResult> {
    this.ensureNotPaused(sessionId);
    const state = this.getState(sessionId);
    state.lastMarker = undefined;
    try {
      await state.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      this.sessions.recordAction(sessionId, {
        tool: 'browser_navigate',
        summary: `Navigate → ${url}`,
        delivery: 'headless',
        ok: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sessions.recordAction(sessionId, {
        tool: 'browser_navigate',
        summary: `Navigate failed: ${url}`,
        delivery: 'headless',
        ok: false,
        error: msg,
      });
      throw err;
    }
    return this.snapshot(sessionId, { includeImage: true });
  }

  async reload(sessionId: string): Promise<{ ok: true; url: string; snapshot: SnapshotFrame | null }> {
    const state = this.getState(sessionId);
    this.syncActivePage(state);
    await state.page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
    const frame = await this.captureFrame(state);
    if (frame) {
      state.lastFrameEmitTs = frame.ts;
      this.sessions.setSnapshot(sessionId, frame);
    }
    this.sessions.update(sessionId, { currentUrl: state.page.url() });
    this.sessions.recordAction(sessionId, {
      tool: 'observer:reload',
      summary: `Reloaded ${state.page.url()}`,
      delivery: 'headless',
      ok: true,
    });
    return { ok: true, url: state.page.url(), snapshot: frame };
  }

  async snapshot(
    sessionId: string,
    options: { includeImage?: boolean; maxElements?: number } = {},
  ): Promise<BrowserSnapshotResult> {
    const state = this.getState(sessionId);
    const maxElements = options.maxElements ?? 80;
    const includeImage = options.includeImage ?? true;

    const allFrames = state.page.frames().filter((f) => !f.isDetached());
    const orderedFrames = [
      state.page.mainFrame(),
      ...allFrames.filter((f) => f !== state.page.mainFrame()),
    ];

    const collected: BrowserElementRef[] = [];
    const nextRefTargets = new Map<string, { frame: Frame; selector: string }>();
    let globalIdx = 0;

    for (const frame of orderedFrames) {
      if (globalIdx >= maxElements) break;
      const isMain = frame === state.page.mainFrame();
      const frameUrl = frame.url();
      if (!isMain && (!frameUrl || frameUrl === 'about:blank')) continue;

      let frameOffset = { x: 0, y: 0 };
      if (!isMain) {
        try {
          const elHandle = await frame.frameElement();
          const box = await elHandle.boundingBox();
          if (box) frameOffset = { x: box.x, y: box.y };
        } catch {
          // Cross-origin or detached iframe offset unavailable.
        }
      }

      const remaining = maxElements - globalIdx;
      const startIdx = globalIdx;

      let extracted: Array<{
        ref: string;
        role: string;
        name: string;
        value?: string;
        type?: string;
        href?: string;
        disabled?: boolean;
        inShadow?: boolean;
        box: { x: number; y: number; width: number; height: number };
      }> = [];

      try {
        extracted = await frame.evaluate(
          (params: { limit: number; startIdx: number; offsetX: number; offsetY: number }) => {
            const matchSelector = [
              'a[href]',
              'button',
              'input',
              'textarea',
              'select',
              '[role="button"]',
              '[role="link"]',
              '[role="textbox"]',
              '[role="checkbox"]',
              '[role="radio"]',
              '[role="tab"]',
              '[role="menuitem"]',
              '[contenteditable="true"]',
            ].join(',');

            const clearStack: Array<Document | ShadowRoot> = [document];
            while (clearStack.length > 0) {
              const root = clearStack.pop()!;
              for (const old of root.querySelectorAll('[data-agent-desk-ref]')) {
                old.removeAttribute('data-agent-desk-ref');
              }
              for (const el of root.querySelectorAll('*')) {
                if (el.shadowRoot) clearStack.push(el.shadowRoot);
              }
            }

            const candidates: Array<{ el: HTMLElement; inShadow: boolean }> = [];
            const walkStack: Array<{ root: Document | ShadowRoot; inShadow: boolean }> = [
              { root: document, inShadow: false },
            ];
            while (walkStack.length > 0) {
              const current = walkStack.pop()!;
              const all = current.root.querySelectorAll('*');
              for (const node of all) {
                if (node instanceof HTMLElement && node.matches(matchSelector)) {
                  candidates.push({ el: node, inShadow: current.inShadow });
                }
                if (node.shadowRoot) {
                  walkStack.push({ root: node.shadowRoot, inShadow: true });
                }
              }
            }

            const results: Array<{
              ref: string;
              role: string;
              name: string;
              value?: string;
              type?: string;
              href?: string;
              disabled?: boolean;
              inShadow?: boolean;
              box: { x: number; y: number; width: number; height: number };
            }> = [];

            let count = 0;
            for (const { el, inShadow } of candidates) {
              if (count >= params.limit) break;
              const rect = el.getBoundingClientRect();
              if (rect.width < 2 || rect.height < 2) continue;
              const style = window.getComputedStyle(el);
              if (
                style.display === 'none' ||
                style.visibility === 'hidden' ||
                Number(style.opacity) === 0
              ) {
                continue;
              }
              if (rect.bottom < 0 || rect.top > window.innerHeight * 2) continue;

              count += 1;
              const ref = `b${params.startIdx + count}`;
              el.setAttribute('data-agent-desk-ref', ref);

              const tag = el.tagName.toLowerCase();
              const inputEl = el as HTMLInputElement;
              const role =
                el.getAttribute('role') ||
                (tag === 'a'
                  ? 'link'
                  : tag === 'button'
                    ? 'button'
                    : tag === 'select'
                      ? 'combobox'
                      : tag === 'textarea'
                        ? 'textbox'
                        : tag === 'input'
                          ? inputEl.type === 'checkbox'
                            ? 'checkbox'
                            : inputEl.type === 'radio'
                              ? 'radio'
                              : inputEl.type === 'submit' || inputEl.type === 'button'
                                ? 'button'
                                : 'textbox'
                          : tag);

              const rootNode = el.getRootNode() as Document | ShadowRoot;
              const labelById = el.id
                ? rootNode.querySelector?.(`label[for="${CSS.escape(el.id)}"]`)?.textContent?.trim()
                : '';
              const wrappingLabel = el.closest('label')?.textContent?.trim() || '';
              const name = (
                el.getAttribute('aria-label') ||
                labelById ||
                el.getAttribute('placeholder') ||
                el.getAttribute('title') ||
                el.innerText ||
                el.textContent ||
                inputEl.value ||
                wrappingLabel ||
                ''
              )
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 120);

              let value: string | undefined;
              if (tag === 'input' || tag === 'textarea' || tag === 'select') {
                if (inputEl.type === 'password') {
                  value = inputEl.value ? '***' : '';
                } else {
                  value = inputEl.value.slice(0, 120);
                }
              }

              results.push({
                ref,
                role,
                name,
                ...(value !== undefined ? { value } : {}),
                ...(tag === 'input' && inputEl.type ? { type: inputEl.type } : {}),
                ...(tag === 'a' && (el as HTMLAnchorElement).href
                  ? { href: (el as HTMLAnchorElement).href.slice(0, 200) }
                  : {}),
                ...((inputEl as { disabled?: boolean }).disabled ? { disabled: true } : {}),
                ...(inShadow ? { inShadow: true } : {}),
                box: {
                  x: Math.round(rect.x + params.offsetX),
                  y: Math.round(rect.y + params.offsetY),
                  width: Math.round(rect.width),
                  height: Math.round(rect.height),
                },
              });
            }

            return results;
          },
          {
            limit: remaining,
            startIdx,
            offsetX: frameOffset.x,
            offsetY: frameOffset.y,
          },
        );
      } catch {
        // Cross-origin or navigating frame skipped cleanly.
        continue;
      }

      const frameLabel = isMain
        ? undefined
        : frame.name() || (() => {
            try {
              const u = new URL(frameUrl);
              return u.pathname && u.pathname !== '/' ? u.pathname : u.host;
            } catch {
              return 'iframe';
            }
          })();

      for (const el of extracted) {
        globalIdx += 1;
        nextRefTargets.set(el.ref, {
          frame,
          selector: `[data-agent-desk-ref="${el.ref}"]`,
        });
        collected.push({
          ...el,
          ...(frameLabel ? { frameName: frameLabel } : {}),
        } as BrowserElementRef);
      }
    }

    const pageInfo = await state.page.evaluate(() => ({
      url: window.location.href,
      title: document.title,
    }));

    state.refTargets = nextRefTargets;

    this.sessions.update(sessionId, {
      currentUrl: pageInfo.url,
      pageTitle: pageInfo.title,
    });

    let frame: SnapshotFrame | undefined;
    if (includeImage) {
      const captured = await this.captureFrame(state);
      if (captured) {
        frame = captured;
        this.sessions.setSnapshot(sessionId, captured);
      }
    }

    const tabs = await this.listTabs(state);
    return {
      sessionId,
      url: pageInfo.url,
      title: pageInfo.title,
      viewport: { ...state.viewport },
      tabs,
      downloads: [...state.downloads],
      elements: collected,
      consoleErrors: [...state.consoleErrors],
      networkErrors: [...state.networkErrors],
      snapshot: frame,
    };
  }

  async configureSession(input: ConfigureBrowserInput): Promise<BrowserSnapshotResult> {
    this.ensureNotPaused(input.sessionId);
    const state = this.getState(input.sessionId);
    const changes: string[] = [];

    const nextViewport =
      input.viewport ??
      (input.preset
        ? {
            width: DEVICE_PRESETS[input.preset].width,
            height: DEVICE_PRESETS[input.preset].height,
          }
        : undefined);

    if (nextViewport) {
      await state.page.setViewportSize(nextViewport);
      state.viewport = { ...nextViewport };
      state.lastMarker = undefined;
      this.sessions.update(input.sessionId, {
        viewport: { ...nextViewport },
        ...(input.lock !== undefined
          ? { viewportLocked: input.lock }
          : input.preset
            ? { viewportLocked: true }
            : {}),
      });
      changes.push(`viewport=${nextViewport.width}x${nextViewport.height}`);
    } else if (input.lock !== undefined) {
      this.sessions.update(input.sessionId, { viewportLocked: input.lock });
    }

    if (input.colorScheme) {
      await state.page.emulateMedia({ colorScheme: input.colorScheme });
      state.colorScheme = input.colorScheme;
      this.sessions.update(input.sessionId, { colorScheme: input.colorScheme });
      changes.push(`scheme=${input.colorScheme}`);
    }

    if (input.extraHeaders) {
      await state.context.setExtraHTTPHeaders(input.extraHeaders);
      changes.push(`headers=[${formatMaskedHeaders(input.extraHeaders)}]`);
    }

    if (input.reload) {
      await state.page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
      changes.push('reloaded');
    } else {
      await state.page.waitForTimeout(80);
    }

    this.sessions.recordAction(input.sessionId, {
      tool: 'browser_configure',
      summary: `Configure ${changes.join(', ') || 'no-op'}`,
      delivery: 'headless',
      ok: true,
    });

    return this.snapshot(input.sessionId, { includeImage: true });
  }

  /**
   * Responsive & layout defect inspector: detects horizontal overflow,
   * overflowing elements, clipped text, broken images, header button overlaps,
   * and optionally returns computed styles + zoomed JPEG crop for a target node
   * resolved by ref, CSS selector, or viewport coordinates (x, y).
   */
  async inspectLayout(input: InspectLayoutInput): Promise<LayoutAuditResult> {
    const state = this.getState(input.sessionId);
    const refTarget = input.ref ? state.refTargets.get(input.ref) : undefined;
    if (input.ref && !refTarget) {
      throw new Error(`Unknown or stale element ref "${input.ref}". Call browser_snapshot first.`);
    }

    const effectiveSelector = refTarget?.selector || input.selector;
    const checkOverflow = input.checkOverflow ?? true;

    const evaluated = await state.page.evaluate(
      (params: {
        selector?: string;
        x?: number;
        y?: number;
        checkOverflow: boolean;
        viewportWidth: number;
      }) => {
        const describeEl = (el: Element): string => {
          const tag = el.tagName.toLowerCase();
          if (el.id) return `${tag}#${el.id}`;
          const cls = Array.from(el.classList).slice(0, 2).join('.');
          if (cls) return `${tag}.${cls}`;
          const parent = el.parentElement;
          if (parent && parent.tagName !== 'BODY' && parent.tagName !== 'HTML') {
            return `${parent.tagName.toLowerCase()} > ${tag}`;
          }
          return tag;
        };

        const vw = params.viewportWidth;
        const docScrollWidth = Math.max(
          document.documentElement.scrollWidth,
          document.body ? document.body.scrollWidth : 0,
          window.innerWidth,
        );
        const horizontalOverflowPx = Math.max(0, Math.round(docScrollWidth - vw));

        const overflowingElements: Array<{
          selector: string;
          tag: string;
          text: string;
          right: number;
          left: number;
          overflowRightPx: number;
        }> = [];
        const clippedTexts: Array<{
          selector: string;
          text: string;
          scrollWidth: number;
          clientWidth: number;
        }> = [];
        const brokenImages: Array<{ src: string; alt: string }> = [];
        const headerOverlaps: Array<{
          a: string;
          b: string;
          overlapWidth: number;
          overlapHeight: number;
        }> = [];

        if (params.checkOverflow) {
          const all = Array.from(document.querySelectorAll('body *'));
          for (const el of all) {
            if (overflowingElements.length >= 10 && clippedTexts.length >= 10) break;
            const rect = el.getBoundingClientRect();
            if (rect.width < 1 || rect.height < 1) continue;
            const st = window.getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden') continue;

            if (
              overflowingElements.length < 10 &&
              (rect.right > vw + 1 || rect.left < -1) &&
              el.tagName !== 'SCRIPT' &&
              el.tagName !== 'STYLE'
            ) {
              // Avoid spamming huge wrapper ancestors when a child is already visible,
              // keep concise direct culprits too.
              overflowingElements.push({
                selector: describeEl(el),
                tag: el.tagName.toLowerCase(),
                text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
                right: Math.round(rect.right),
                left: Math.round(rect.left),
                overflowRightPx: Math.max(0, Math.round(rect.right - vw)),
              });
            }

            if (
              clippedTexts.length < 10 &&
              (st.overflowX === 'hidden' || st.overflowX === 'clip') &&
              el.scrollWidth > el.clientWidth + 2 &&
              el.clientWidth > 0 &&
              (el.textContent || '').trim().length > 0
            ) {
              clippedTexts.push({
                selector: describeEl(el),
                text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
                scrollWidth: Math.round(el.scrollWidth),
                clientWidth: Math.round(el.clientWidth),
              });
            }
          }

          for (const img of Array.from(document.querySelectorAll('img'))) {
            if (img.complete && img.naturalWidth === 0) {
              brokenImages.push({
                src: (img.getAttribute('src') || '').slice(0, 200),
                alt: (img.getAttribute('alt') || '').slice(0, 80),
              });
            }
          }

          // Check overlaps among interactive controls inside headers/navs
          const headers = Array.from(document.querySelectorAll('header, [role="banner"], nav'));
          for (const h of headers) {
            const items = Array.from(
              h.querySelectorAll('a, button, input, select, [role="button"], [role="link"]'),
            ).filter((el) => {
              const r = el.getBoundingClientRect();
              const s = window.getComputedStyle(el);
              return r.width > 2 && r.height > 2 && s.display !== 'none' && s.visibility !== 'hidden';
            });

            for (let i = 0; i < items.length && headerOverlaps.length < 8; i += 1) {
              const a = items[i];
              const ra = a.getBoundingClientRect();
              for (let j = i + 1; j < items.length && headerOverlaps.length < 8; j += 1) {
                const b = items[j];
                if (a.contains(b) || b.contains(a)) continue;
                const rb = b.getBoundingClientRect();
                const ow = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
                const oh = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
                if (ow > 4 && oh > 4) {
                  headerOverlaps.push({
                    a: describeEl(a),
                    b: describeEl(b),
                    overlapWidth: Math.round(ow),
                    overlapHeight: Math.round(oh),
                  });
                }
              }
            }
          }
        }

        let target: LayoutElementInfo | undefined;
        let targetEl: Element | null = null;
        if (params.selector) {
          targetEl = document.querySelector(params.selector);
        } else if (typeof params.x === 'number' && typeof params.y === 'number') {
          const stack = document.elementsFromPoint(params.x, params.y);
          targetEl = stack[0] || null;
        }

        if (targetEl) {
          const rect = targetEl.getBoundingClientRect();
          const cs = window.getComputedStyle(targetEl);
          const keys = [
            'display',
            'position',
            'flexDirection',
            'flexWrap',
            'justifyContent',
            'alignItems',
            'gap',
            'width',
            'maxWidth',
            'height',
            'padding',
            'margin',
            'overflow',
            'overflowX',
            'whiteSpace',
            'fontSize',
            'lineHeight',
            'zIndex',
            'color',
            'backgroundColor',
          ];
          const computedStyles: Record<string, string> = {};
          for (const k of keys) {
            const val = cs.getPropertyValue(
              k.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`),
            );
            if (val) computedStyles[k] = val;
          }
          target = {
            selector: describeEl(targetEl),
            tag: targetEl.tagName.toLowerCase(),
            text: (targetEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
            rect: {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            },
            scrollWidth: Math.round(targetEl.scrollWidth),
            clientWidth: Math.round(targetEl.clientWidth),
            overflowRightPx: Math.max(0, Math.round(rect.right - vw)),
            computedStyles,
          };
        }

        return {
          url: window.location.href,
          documentScrollWidth: Math.round(docScrollWidth),
          horizontalOverflowPx,
          overflowingElements,
          clippedTexts,
          brokenImages,
          headerOverlaps,
          target,
        };
      },
      {
        selector: effectiveSelector,
        x: input.x,
        y: input.y,
        checkOverflow,
        viewportWidth: state.viewport.width,
      },
    );

    if (typeof input.x === 'number' && typeof input.y === 'number') {
      state.lastMarker = { x: Math.round(input.x), y: Math.round(input.y) };
    } else if (evaluated.target && evaluated.target.rect.width > 0) {
      state.lastMarker = {
        x: Math.round(evaluated.target.rect.x + evaluated.target.rect.width / 2),
        y: Math.round(evaluated.target.rect.y + evaluated.target.rect.height / 2),
      };
    }

    let cropImage: SnapshotFrame | undefined;
    if ((input.crop ?? true) && evaluated.target) {
      const pad = 16;
      const r = evaluated.target.rect;
      const clipX = Math.max(0, Math.floor(r.x - pad));
      const clipY = Math.max(0, Math.floor(r.y - pad));
      const maxW = state.viewport.width - clipX;
      const maxH = state.viewport.height - clipY;
      const clipW = Math.min(maxW, Math.ceil(r.width + pad * 2));
      const clipH = Math.min(maxH, Math.ceil(r.height + pad * 2));
      if (clipW >= 4 && clipH >= 4) {
        try {
          const buf = await state.page.screenshot({
            type: 'jpeg',
            quality: 90,
            clip: { x: clipX, y: clipY, width: clipW, height: clipH },
          });
          cropImage = {
            ts: Date.now(),
            mimeType: 'image/jpeg',
            dataBase64: buf.toString('base64'),
            width: clipW,
            height: clipH,
          };
        } catch {
          // Ignore clip capture errors on off-screen nodes.
        }
      }
    }

    this.sessions.recordAction(input.sessionId, {
      tool: 'browser_inspect_layout',
      summary: `Layout audit${evaluated.target ? ` (${evaluated.target.selector})` : ''} — overflow=${evaluated.horizontalOverflowPx}px, overlaps=${evaluated.headerOverlaps.length}`,
      delivery: 'headless',
      ok: true,
      marker: state.lastMarker,
    });

    return {
      sessionId: input.sessionId,
      url: evaluated.url,
      viewport: { ...state.viewport },
      documentScrollWidth: evaluated.documentScrollWidth,
      horizontalOverflowPx: evaluated.horizontalOverflowPx,
      overflowingElements: evaluated.overflowingElements,
      clippedTexts: evaluated.clippedTexts,
      brokenImages: evaluated.brokenImages,
      headerOverlaps: evaluated.headerOverlaps,
      networkErrors: [...state.networkErrors],
      consoleErrors: [...state.consoleErrors],
      ...(evaluated.target ? { target: evaluated.target } : {}),
      ...(cropImage ? { cropImage } : {}),
    };
  }

  private resolveLocator(
    state: BrowserSessionState,
    ref?: string,
    selector?: string,
  ) {
    if (ref) {
      const mapped = state.refTargets.get(ref);
      if (!mapped) {
        throw new Error(
          `Unknown or stale element ref "${ref}". Call browser_snapshot first.`,
        );
      }
      return mapped.frame.locator(mapped.selector).first();
    }
    if (selector) {
      return state.page.locator(selector).first();
    }
    throw new Error('Either ref or selector is required.');
  }

  async act(input: BrowserActInput): Promise<BrowserSnapshotResult> {
    this.ensureNotPaused(input.sessionId);
    const state = this.getState(input.sessionId);
    this.syncActivePage(state);
    let evalResult: unknown;

    try {
      if (input.action === 'click') {
        const loc = this.resolveLocator(state, input.ref, input.selector);
        const box = await loc.boundingBox().catch(() => null);
        if (box) {
          state.lastMarker = {
            x: Math.round(box.x + box.width / 2),
            y: Math.round(box.y + box.height / 2),
          };
        }
        await loc.click({ timeout: 10_000 });
        // Give popups/OAuth windows or navigations a brief moment to settle
        await state.page.waitForTimeout(120).catch(() => {});
        this.syncActivePage(state);
        await state.page.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => {});
        this.sessions.recordAction(input.sessionId, {
          tool: 'browser_act:click',
          summary: `Click ${input.ref || input.selector}`,
          delivery: 'headless',
          ok: true,
          marker: state.lastMarker,
        });
      } else if (input.action === 'fill') {
        const loc = this.resolveLocator(state, input.ref, input.selector);
        const inputType = await loc.getAttribute('type').catch(() => null);
        const box = await loc.boundingBox().catch(() => null);
        if (box) {
          state.lastMarker = {
            x: Math.round(box.x + box.width / 2),
            y: Math.round(box.y + box.height / 2),
          };
        }
        await loc.fill(input.value, { timeout: 10_000 });
        this.sessions.recordAction(input.sessionId, {
          tool: 'browser_act:fill',
          summary: `Fill ${input.ref || input.selector} (${inputType === 'password' ? '***' : input.value.slice(0, 32)})`,
          delivery: 'headless',
          ok: true,
          marker: state.lastMarker,
        });
      } else if (input.action === 'press') {
        if (input.ref || input.selector) {
          const loc = this.resolveLocator(state, input.ref, input.selector);
          await loc.press(input.key, { timeout: 10_000 });
        } else {
          await state.page.keyboard.press(input.key);
        }
        this.sessions.recordAction(input.sessionId, {
          tool: 'browser_act:press',
          summary: `Press ${input.key}`,
          delivery: 'headless',
          ok: true,
        });
      } else if (input.action === 'select') {
        const loc = this.resolveLocator(state, input.ref, input.selector);
        await loc.selectOption(input.value, { timeout: 10_000 });
        this.sessions.recordAction(input.sessionId, {
          tool: 'browser_act:select',
          summary: `Select "${input.value}" on ${input.ref || input.selector}`,
          delivery: 'headless',
          ok: true,
        });
      } else if (input.action === 'scroll') {
        const dist = input.amount ?? 500;
        const dx = input.direction === 'left' ? -dist : input.direction === 'right' ? dist : 0;
        const dy = input.direction === 'up' ? -dist : input.direction === 'down' ? dist : 0;
        await state.page.mouse.wheel(dx, dy);
        this.sessions.recordAction(input.sessionId, {
          tool: 'browser_act:scroll',
          summary: `Scroll ${input.direction} ${dist}px`,
          delivery: 'headless',
          ok: true,
        });
      } else if (input.action === 'wait_for') {
        const timeout = input.timeoutMs ?? 10_000;
        if (input.selector) {
          await state.page.locator(input.selector).first().waitFor({ timeout });
        } else if (input.text) {
          await state.page.getByText(input.text).first().waitFor({ timeout });
        }
        this.sessions.recordAction(input.sessionId, {
          tool: 'browser_act:wait_for',
          summary: `Wait for ${input.selector || input.text}`,
          delivery: 'headless',
          ok: true,
        });
      } else if (input.action === 'upload') {
        const loc = this.resolveLocator(state, input.ref, input.selector);
        await loc.setInputFiles(input.files, { timeout: 10_000 });
        this.sessions.recordAction(input.sessionId, {
          tool: 'browser_act:upload',
          summary: `Upload ${input.files.length} file(s) to ${input.ref || input.selector}`,
          delivery: 'headless',
          ok: true,
        });
      } else if (input.action === 'drag') {
        const src = this.resolveLocator(state, input.ref, input.selector);
        const dst = this.resolveLocator(state, input.targetRef, input.targetSelector);
        await src.dragTo(dst, { timeout: 10_000 });
        this.sessions.recordAction(input.sessionId, {
          tool: 'browser_act:drag',
          summary: `Drag ${input.ref || input.selector} → ${input.targetRef || input.targetSelector}`,
          delivery: 'headless',
          ok: true,
        });
      } else if (input.action === 'eval') {
        const raw = await state.page.evaluate((expr: string) => {
          const val = (0, eval)(expr);
          return val === undefined ? null : val;
        }, input.expression);
        const serialized = JSON.stringify(raw);
        evalResult =
          serialized && serialized.length > 4000
            ? `${serialized.slice(0, 4000)}…(truncated)`
            : raw;
        this.sessions.recordAction(input.sessionId, {
          tool: 'browser_act:eval',
          summary: `Eval ${input.expression.slice(0, 48)}`,
          delivery: 'headless',
          ok: true,
        });
      } else if (input.action === 'switch_tab') {
        this.syncActivePage(state);
        if (input.tabIndex < 0 || input.tabIndex >= state.pages.length) {
          throw new Error(`Tab index ${input.tabIndex} out of range (0..${state.pages.length - 1})`);
        }
        state.activePageIndex = input.tabIndex;
        state.page = state.pages[input.tabIndex];
        await state.page.bringToFront().catch(() => {});
        state.lastMarker = undefined;
        this.sessions.recordAction(input.sessionId, {
          tool: 'browser_act:switch_tab',
          summary: `Switch to tab ${input.tabIndex} (${state.page.url()})`,
          delivery: 'headless',
          ok: true,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sessions.recordAction(input.sessionId, {
        tool: `browser_act:${input.action}`,
        summary: `Failed ${input.action}`,
        delivery: 'headless',
        ok: false,
        error: msg,
      });
      throw err;
    }

    const snap = await this.snapshot(input.sessionId, { includeImage: true });
    return evalResult !== undefined ? { ...snap, evalResult } : snap;
  }

  private attachPopupHandlers(state: BrowserSessionState, popup: Page): void {
    this.attachPageListeners(state, popup);
    state.pages.push(popup);
    state.activePageIndex = state.pages.length - 1;
    state.page = popup;
    state.lastMarker = undefined;
    void popup.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    this.sessions.recordAction(state.id, {
      tool: 'browser:popup_opened',
      summary: `Switched to new tab/popup (${popup.url() || 'about:blank'})`,
      delivery: 'headless',
      ok: true,
    });
    popup.on('close', () => {
      const closedIdx = state.pages.indexOf(popup);
      if (closedIdx >= 0) {
        state.pages.splice(closedIdx, 1);
      }
      this.syncActivePage(state);
      if (state.page && !state.page.isClosed()) {
        this.sessions.update(state.id, { currentUrl: state.page.url() });
      }
    });
  }

  private async stopCdpSession(state: BrowserSessionState, detach = true): Promise<void> {
    if (state.screencastFallbackTimer) {
      clearInterval(state.screencastFallbackTimer);
      state.screencastFallbackTimer = undefined;
    }
    state.streamMode = null;
    const cdp = state.cdpSession;
    if (detach) {
      state.cdpSession = undefined;
      state.cdpSessionPage = undefined;
      state.cdpScreencastAttached = false;
    }
    if (cdp) {
      await cdp.send('Page.stopScreencast').catch(() => {});
      if (detach) {
        await cdp.detach().catch(() => {});
      }
    }
  }

  private async ensureCdpSession(state: BrowserSessionState): Promise<CDPSession> {
    this.syncActivePage(state);
    if (state.cdpSession && state.cdpSessionPage === state.page) {
      return state.cdpSession;
    }
    if (state.cdpSession) {
      await this.stopCdpSession(state, true);
    }
    const cdp = await state.context.newCDPSession(state.page);
    state.cdpSession = cdp;
    state.cdpSessionPage = state.page;
    state.cdpScreencastAttached = false;
    return cdp;
  }

  private getDesiredStreamMode(state: BrowserSessionState): StreamMode | null {
    if (state.interactiveViewers > 0) return 'interactive';
    if (state.previewViewers > 0) return 'preview';
    return null;
  }

  /**
   * Synchronizes CDP Page.startScreencast with active viewers:
   * - `interactive`: up to 60 FPS native 2× Retina binary JPEG (quality 78)
   * - `preview`:     ~5 FPS throttled snapshots (quality 88)
   * Uses --force-device-scale-factor=2 so CDP outputs crisp 2× frames directly.
   */
  private async syncScreencastMode(state: BrowserSessionState): Promise<void> {
    if (state.liveWindow || state.page.isClosed()) {
      await this.stopCdpSession(state, true);
      return;
    }
    const desired = this.getDesiredStreamMode(state);
    if (!desired) {
      await this.stopCdpSession(state, true);
      return;
    }
    this.syncActivePage(state);
    if (
      state.cdpSession &&
      state.cdpSessionPage === state.page &&
      state.cdpScreencastAttached &&
      state.streamMode === desired
    ) {
      return;
    }

    const prevMode = state.streamMode;
    const reuseCdp = Boolean(state.cdpSession && state.cdpSessionPage === state.page);
    await this.stopCdpSession(state, !reuseCdp);
    state.streamMode = desired;
    if (prevMode === 'interactive' && desired === 'preview') {
      state.lastPreviewSnapshotTs = 0;
    }
    const quality = desired === 'interactive' ? 78 : 88;
    const maxDim = desired === 'interactive' ? 1440 : 2048;

    try {
      const cdp = await this.ensureCdpSession(state);

      if (!state.cdpScreencastAttached) {
        state.cdpScreencastAttached = true;
        cdp.on('Page.screencastFrame', (payload: { data: string; sessionId: number }) => {
          void cdp.send('Page.screencastFrameAck', { sessionId: payload.sessionId }).catch(() => {});
          if (state.cdpSession !== cdp || state.liveWindow || state.page.isClosed()) return;
          const now = Date.now();
          const wantInteractive = state.interactiveViewers > 0;
          const emitBinary = wantInteractive
            ? now - state.lastBinaryEmitTs >= 14
            : now - state.lastBinaryEmitTs >= 180;
          const emitPreview = now - state.lastPreviewSnapshotTs >= 200;

          if (!emitBinary && !emitPreview) return;

          const w = state.viewport.width;
          const h = state.viewport.height;

          if (emitBinary && state.binaryListeners.size > 0) {
            state.lastBinaryEmitTs = now;
            const bytes = Buffer.from(payload.data, 'base64');
            const pkt: BinaryFramePacket = { width: w, height: h, ts: now, mimeType: 'image/jpeg', bytes };
            for (const listener of state.binaryListeners) {
              if (listener.mode === 'interactive' || emitPreview) {
                try {
                  listener.send(pkt);
                } catch {
                  // Ignore broken viewer socket.
                }
              }
            }
          }

          if (emitPreview) {
            state.lastPreviewSnapshotTs = now;
            state.lastFrameEmitTs = now;
            this.sessions.setSnapshot(state.id, {
              ts: now,
              mimeType: 'image/jpeg',
              dataBase64: payload.data,
              width: w,
              height: h,
              marker: state.lastMarker,
            });
          }
        });
      }

      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality,
        maxWidth: maxDim,
        maxHeight: maxDim,
        everyNthFrame: 1,
      });
    } catch {
      await this.stopCdpSession(state, true);
      const interval = desired === 'interactive' ? 60 : 300;
      state.screencastFallbackTimer = setInterval(() => {
        if (state.refreshing || state.liveWindow || state.page.isClosed()) return;
        state.refreshing = true;
        void this.captureFrame(state)
          .then((frame) => {
            if (!frame) return;
            state.lastFrameEmitTs = frame.ts;
            this.sessions.setSnapshot(state.id, frame);
            if (state.binaryListeners.size > 0) {
              const bytes = Buffer.from(frame.dataBase64, 'base64');
              const pkt: BinaryFramePacket = {
                width: frame.width,
                height: frame.height,
                ts: frame.ts,
                mimeType: 'image/jpeg',
                bytes,
              };
              for (const listener of state.binaryListeners) {
                try {
                  listener.send(pkt);
                } catch {
                  // Ignore.
                }
              }
            }
          })
          .catch(() => {})
          .finally(() => {
            state.refreshing = false;
          });
      }, interval);
      state.screencastFallbackTimer.unref?.();
    }
  }

  async startScreencast(sessionId: string, mode: StreamMode = 'preview'): Promise<void> {
    const state = this.states.get(sessionId);
    if (!state) return;
    if (mode === 'interactive') state.interactiveViewers += 1;
    else state.previewViewers += 1;
    await this.syncScreencastMode(state);
  }

  async stopScreencast(sessionId: string, mode: StreamMode = 'preview'): Promise<void> {
    const state = this.states.get(sessionId);
    if (!state) return;
    if (mode === 'interactive') {
      state.interactiveViewers = Math.max(0, state.interactiveViewers - 1);
    } else {
      state.previewViewers = Math.max(0, state.previewViewers - 1);
    }
    await this.syncScreencastMode(state);
  }

  attachBinaryViewer(
    sessionId: string,
    initialMode: StreamMode,
    send: (pkt: BinaryFramePacket) => void,
  ): { setMode(next: StreamMode): void; detach(): void } {
    const state = this.states.get(sessionId);
    if (!state) {
      return { setMode() {}, detach() {} };
    }
    const handle: BinaryViewerHandle = { mode: initialMode, send };
    state.binaryListeners.add(handle);
    if (initialMode === 'interactive') state.interactiveViewers += 1;
    else state.previewViewers += 1;
    void this.syncScreencastMode(state);

    let detached = false;
    return {
      setMode: (next) => {
        if (detached || handle.mode === next) return;
        if (handle.mode === 'interactive') {
          state.interactiveViewers = Math.max(0, state.interactiveViewers - 1);
        } else {
          state.previewViewers = Math.max(0, state.previewViewers - 1);
        }
        handle.mode = next;
        if (next === 'interactive') state.interactiveViewers += 1;
        else state.previewViewers += 1;
        void this.syncScreencastMode(state);
      },
      detach: () => {
        if (detached) return;
        detached = true;
        state.binaryListeners.delete(handle);
        if (handle.mode === 'interactive') {
          state.interactiveViewers = Math.max(0, state.interactiveViewers - 1);
        } else {
          state.previewViewers = Math.max(0, state.previewViewers - 1);
        }
        void this.syncScreencastMode(state);
      },
    };
  }

  /**
   * Zero-sleep low-latency input path for live 60 FPS WebSocket sessions.
   * Dispatches directly via CDP Input.dispatchMouseEvent / Input.insertText
   * to bypass Playwright wrapper locks and keep cursor-targeted wheel smooth.
   */
  async fastInput(sessionId: string, event: InteractiveInputEvent): Promise<void> {
    const state = this.getState(sessionId);
    this.syncActivePage(state);
    if (state.page.isClosed()) return;

    const getCdp = async (): Promise<CDPSession | null> => {
      try {
        return await this.ensureCdpSession(state);
      } catch {
        return null;
      }
    };

    const buttonBit = (btn?: 'left' | 'right') => (btn === 'right' ? 2 : 1);

    if (event.type === 'mousemove') {
      state.lastMousePos = { x: event.x, y: event.y };
      const cdp = await getCdp();
      if (cdp) {
        await cdp
          .send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: event.x,
            y: event.y,
            button: 'none',
            buttons: state.mouseButtonsMask,
          })
          .catch(() => state.page.mouse.move(event.x, event.y));
      } else {
        await state.page.mouse.move(event.x, event.y);
      }
      return;
    }

    if (event.type === 'wheel') {
      const x = event.x !== undefined ? event.x : state.lastMousePos.x;
      const y = event.y !== undefined ? event.y : state.lastMousePos.y;
      if (event.x !== undefined && event.y !== undefined) {
        state.lastMousePos = { x: event.x, y: event.y };
      }
      const cdp = await getCdp();
      if (cdp) {
        await cdp
          .send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x,
            y,
            deltaX: event.deltaX,
            deltaY: event.deltaY,
          })
          .catch(async () => {
            await state.page.mouse.move(x, y);
            await state.page.mouse.wheel(event.deltaX, event.deltaY);
          });
      } else {
        await state.page.mouse.move(x, y);
        await state.page.mouse.wheel(event.deltaX, event.deltaY);
      }
      return;
    }

    if (event.type === 'mousedown') {
      const btn = event.button ?? 'left';
      state.lastMousePos = { x: event.x, y: event.y };
      state.mouseButtonsMask |= buttonBit(btn);
      state.lastMarker = { x: Math.round(event.x), y: Math.round(event.y) };
      const cdp = await getCdp();
      if (cdp) {
        await cdp
          .send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: event.x,
            y: event.y,
            button: btn,
            buttons: state.mouseButtonsMask,
            clickCount: 1,
          })
          .catch(async () => {
            await state.page.mouse.move(event.x, event.y);
            await state.page.mouse.down({ button: btn });
          });
      } else {
        await state.page.mouse.move(event.x, event.y);
        await state.page.mouse.down({ button: btn });
      }
    } else if (event.type === 'mouseup') {
      const btn = event.button ?? 'left';
      state.lastMousePos = { x: event.x, y: event.y };
      state.mouseButtonsMask &= ~buttonBit(btn);
      const cdp = await getCdp();
      if (cdp) {
        await cdp
          .send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: event.x,
            y: event.y,
            button: btn,
            buttons: state.mouseButtonsMask,
            clickCount: 1,
          })
          .catch(async () => {
            await state.page.mouse.move(event.x, event.y);
            await state.page.mouse.up({ button: btn });
          });
      } else {
        await state.page.mouse.move(event.x, event.y);
        await state.page.mouse.up({ button: btn });
      }
    } else if (event.type === 'click') {
      const btn = event.button ?? 'left';
      const clickCount = event.clickCount ?? 1;
      const bit = buttonBit(btn);
      state.lastMousePos = { x: event.x, y: event.y };
      state.lastMarker = { x: Math.round(event.x), y: Math.round(event.y) };
      const cdp = await getCdp();
      if (cdp) {
        try {
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: event.x,
            y: event.y,
            button: 'none',
            buttons: state.mouseButtonsMask,
          });
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: event.x,
            y: event.y,
            button: btn,
            buttons: state.mouseButtonsMask | bit,
            clickCount,
          });
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: event.x,
            y: event.y,
            button: btn,
            buttons: state.mouseButtonsMask,
            clickCount,
          });
        } catch {
          await state.page.mouse.click(event.x, event.y, { button: btn, clickCount });
        }
      } else {
        await state.page.mouse.click(event.x, event.y, { button: btn, clickCount });
      }
    } else if (event.type === 'insertText' || event.type === 'type') {
      const cdp = await getCdp();
      if (cdp) {
        await cdp
          .send('Input.insertText', { text: event.text })
          .catch(() => state.page.keyboard.insertText(event.text));
      } else {
        await state.page.keyboard.insertText(event.text);
      }
    } else if (event.type === 'key') {
      await state.page.keyboard.press(normalizeShortcutKey(event.key));
    }

    const now = Date.now();
    const currentInfo = this.sessions.get(sessionId);
    const nextUrl = state.page.url();
    if (now - state.lastHumanMetaEmitTs >= 400 || nextUrl !== currentInfo?.currentUrl) {
      state.lastHumanMetaEmitTs = now;
      this.sessions.update(sessionId, {
        currentUrl: nextUrl,
        humanActionsCount: (currentInfo?.humanActionsCount ?? 0) + 1,
        lastHumanActionTs: now,
      });
    }
  }

  async clipboardCopy(
    sessionId: string,
    options: { cut?: boolean } = {},
  ): Promise<{ ok: true; text: string }> {
    const state = this.getState(sessionId);
    this.syncActivePage(state);
    if (state.page.isClosed()) {
      return { ok: true, text: '' };
    }

    const readSelection = async (): Promise<{ text: string; editable: boolean }> =>
      state.page.evaluate(() => {
        let doc: Document = document;
        let active: Element | null = doc.activeElement;
        const visited = new Set<Element>();

        while (active && !visited.has(active)) {
          visited.add(active);
          if (active.shadowRoot && active.shadowRoot.activeElement) {
            active = active.shadowRoot.activeElement;
            continue;
          }
          if (active.tagName === 'IFRAME') {
            try {
              const frameDoc = (active as HTMLIFrameElement).contentDocument;
              if (frameDoc) {
                doc = frameDoc;
                active = frameDoc.activeElement;
                continue;
              }
            } catch {
              break;
            }
          }
          break;
        }

        if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
          const input = active as HTMLInputElement | HTMLTextAreaElement;
          if (input.tagName === 'INPUT' && input.type.toLowerCase() === 'password') {
            return { text: '', editable: false };
          }
          const start = typeof input.selectionStart === 'number' ? input.selectionStart : 0;
          const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start;
          return {
            text: end > start ? input.value.slice(start, end) : '',
            editable: !input.readOnly && !input.disabled,
          };
        }

        const sel = doc.getSelection?.() ?? window.getSelection?.();
        const text = sel ? sel.toString() : '';
        const editable = Boolean(
          active &&
            (active as HTMLElement).isContentEditable,
        );
        return { text, editable };
      });

    let info: { text: string; editable: boolean } = { text: '', editable: false };
    try {
      info = await readSelection();
    } catch {
      return { ok: true, text: '' };
    }

    if (options.cut && info.text.length > 0 && info.editable) {
      await state.page.keyboard.press(normalizeShortcutKey('Meta+x')).catch(() => {});
      const after = await readSelection().catch(() => ({ text: '', editable: false }));
      if (after.text === info.text) {
        await state.page.keyboard.press('Backspace').catch(() => {});
      }
    }

    return { ok: true, text: info.text };
  }

  async clipboardPaste(sessionId: string, text: string): Promise<{ ok: true }> {
    const state = this.getState(sessionId);
    this.syncActivePage(state);
    if (state.page.isClosed() || !text) {
      return { ok: true };
    }
    await this.fastInput(sessionId, { type: 'insertText', text });
    return { ok: true };
  }

  async startTrace(
    sessionId: string,
    options: { screenshots?: boolean; snapshots?: boolean } = {},
  ): Promise<{ ok: true; sessionId: string }> {
    const state = this.getState(sessionId);
    if (state.tracingActive) {
      return { ok: true, sessionId };
    }
    await state.context.tracing.start({
      screenshots: options.screenshots ?? true,
      snapshots: options.snapshots ?? true,
    });
    state.tracingActive = true;
    this.sessions.recordAction(sessionId, {
      tool: 'browser:trace_start',
      summary: 'Started Playwright trace recording',
      delivery: 'headless',
      ok: true,
    });
    return { ok: true, sessionId };
  }

  async stopTrace(sessionId: string): Promise<{ ok: true; path: string; sizeBytes: number }> {
    const state = this.getState(sessionId);
    if (!state.tracingActive) {
      throw new Error(`No active trace recording for session ${sessionId}`);
    }
    await mkdir(this.tracesDir, { recursive: true, mode: 0o700 });
    const outPath = join(this.tracesDir, `${sessionId}-${Date.now()}.zip`);
    await state.context.tracing.stop({ path: outPath });
    state.tracingActive = false;
    await chmod(outPath, 0o600).catch(() => {});
    const st = await stat(outPath).catch(() => null);
    this.sessions.recordAction(sessionId, {
      tool: 'browser:trace_stop',
      summary: `Saved Playwright trace (${st?.size ?? 0} bytes)`,
      delivery: 'headless',
      ok: true,
    });
    return { ok: true, path: outPath, sizeBytes: st?.size ?? 0 };
  }

  /**
   * Direct human input forwarded from the Observer live viewport so the user
   * can click, scroll, type (including Cyrillic & paste) directly inside the
   * agent's isolated headless session.
   */
  async interactiveInput(
    sessionId: string,
    event: InteractiveInputEvent,
  ): Promise<{ ok: true; url: string; snapshot: SnapshotFrame | null }> {
    const state = this.getState(sessionId);
    this.syncActivePage(state);

    if (event.type === 'mousemove') {
      await state.page.mouse.move(event.x, event.y);
      return { ok: true, url: state.page.url(), snapshot: this.sessions.getSnapshot(sessionId) };
    } else if (event.type === 'mousedown') {
      state.lastMarker = { x: Math.round(event.x), y: Math.round(event.y) };
      await state.page.mouse.move(event.x, event.y);
      await state.page.mouse.down({ button: event.button ?? 'left' });
    } else if (event.type === 'mouseup') {
      await state.page.mouse.move(event.x, event.y);
      await state.page.mouse.up({ button: event.button ?? 'left' });
    } else if (event.type === 'click') {
      state.lastMarker = { x: Math.round(event.x), y: Math.round(event.y) };
      await state.page.mouse.click(event.x, event.y, {
        button: event.button ?? 'left',
        clickCount: event.clickCount ?? 1,
      });
      await state.page.waitForTimeout(80).catch(() => {});
      this.syncActivePage(state);
      await state.page.waitForLoadState('domcontentloaded', { timeout: 4000 }).catch(() => {});
    } else if (event.type === 'insertText' || event.type === 'type') {
      await state.page.keyboard.insertText(event.text);
      await state.page.waitForTimeout(40).catch(() => {});
    } else if (event.type === 'key') {
      await state.page.keyboard.press(normalizeShortcutKey(event.key));
      await state.page.waitForTimeout(80).catch(() => {});
      this.syncActivePage(state);
      await state.page.waitForLoadState('domcontentloaded', { timeout: 4000 }).catch(() => {});
    } else if (event.type === 'wheel') {
      if (event.x !== undefined && event.y !== undefined) {
        await state.page.mouse.move(event.x, event.y);
      }
      await state.page.mouse.wheel(event.deltaX, event.deltaY);
      await state.page.waitForTimeout(50).catch(() => {});
    }

    let frame = this.sessions.getSnapshot(sessionId);
    if (!frame || Date.now() - state.lastFrameEmitTs > 50) {
      const fresh = await this.captureFrame(state);
      if (fresh) {
        state.lastFrameEmitTs = fresh.ts;
        this.sessions.setSnapshot(sessionId, fresh);
        frame = fresh;
      }
    }
    const currentInfo = this.sessions.get(sessionId);
    this.sessions.update(sessionId, {
      currentUrl: state.page.url(),
      humanActionsCount: (currentInfo?.humanActionsCount ?? 0) + 1,
      lastHumanActionTs: Date.now(),
    });

    return { ok: true, url: state.page.url(), snapshot: frame };
  }

  /**
   * Opens a real visible Chromium window hydrated with the session's current
   * cookies/localStorage. Continuously caches storageState while open and
   * automatically syncs everything back into the headless session on close.
   */
  async openLiveWindow(sessionId: string): Promise<{ ok: true; url: string }> {
    const state = this.getState(sessionId);
    if (state.liveWindow) {
      await state.liveWindow.page.bringToFront().catch(() => {});
      return { ok: true, url: state.liveWindow.lastUrl };
    }

    this.syncActivePage(state);
    await this.stopCdpSession(state);

    const initialState = await state.context.storageState();
    const initialUrl = state.page.url() || 'about:blank';

    this.sessions.setStatus(sessionId, 'paused');
    this.sessions.update(sessionId, { liveWindowOpen: true });

    const headedBrowser = await chromium.launch({
      headless: false,
      args: ['--no-sandbox'],
    });
    const headedContext = await headedBrowser.newContext({
      viewport: state.viewport,
      storageState: initialState,
      ...(state.effectiveProxy ? { proxy: state.effectiveProxy } : {}),
      ...(state.locale ? { locale: state.locale } : {}),
      ...(state.timezoneId ? { timezoneId: state.timezoneId } : {}),
      ...(state.colorScheme ? { colorScheme: state.colorScheme } : {}),
      ...(state.extraHeaders && Object.keys(state.extraHeaders).length > 0
        ? { extraHTTPHeaders: state.extraHeaders }
        : {}),
      ...(state.userAgent ? { userAgent: state.userAgent } : {}),
    });
    const headedPage = await headedContext.newPage();

    const handle: LiveWindowHandle = {
      browser: headedBrowser,
      context: headedContext,
      page: headedPage,
      lastState: initialState,
      lastUrl: initialUrl,
      syncTimer: setInterval(() => {
        if (handle.finishing || headedPage.isClosed()) return;
        void headedContext
          .storageState()
          .then((st) => {
            handle.lastState = st;
            if (!headedPage.isClosed()) handle.lastUrl = headedPage.url();
          })
          .catch(() => {});
      }, 1200),
      finishing: false,
    };
    handle.syncTimer.unref?.();
    state.liveWindow = handle;

    headedPage.on('framenavigated', (frame) => {
      if (frame === headedPage.mainFrame()) {
        handle.lastUrl = frame.url();
        void headedContext
          .storageState()
          .then((st) => {
            handle.lastState = st;
          })
          .catch(() => {});
      }
    });

    headedPage.on('close', () => {
      void this.finishLiveWindow(sessionId);
    });
    headedBrowser.on('disconnected', () => {
      void this.finishLiveWindow(sessionId);
    });

    if (initialUrl && initialUrl !== 'about:blank') {
      await headedPage.goto(initialUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    }
    await headedPage.bringToFront().catch(() => {});

    this.sessions.recordAction(sessionId, {
      tool: 'live_window:open',
      summary: `Opened live Chromium window for ${initialUrl}`,
      delivery: 'foreground',
      ok: true,
    });

    return { ok: true, url: initialUrl };
  }

  async finishLiveWindow(sessionId: string): Promise<{ ok: boolean; url?: string }> {
    const state = this.states.get(sessionId);
    if (!state?.liveWindow || state.liveWindow.finishing) {
      return { ok: false };
    }

    const handle = state.liveWindow;
    handle.finishing = true;
    clearInterval(handle.syncTimer);

    if (!handle.page.isClosed()) {
      try {
        handle.lastState = await handle.context.storageState();
        handle.lastUrl = handle.page.url() || handle.lastUrl;
      } catch {
        // Use last cached state.
      }
    }

    await handle.browser.close().catch(() => {});
    state.liveWindow = undefined;

    // Rebuild the headless context hydrated with the synced cookies/localStorage.
    const browser = await this.ensureBrowser();
    const oldContext = state.context;
    const newContext = await browser.newContext({
      viewport: state.viewport,
      deviceScaleFactor: state.deviceScaleFactor ?? 2,
      storageState: handle.lastState,
      ...(state.effectiveProxy ? { proxy: state.effectiveProxy } : {}),
      ...(state.isMobile !== undefined ? { isMobile: state.isMobile } : {}),
      ...(state.hasTouch !== undefined ? { hasTouch: state.hasTouch } : {}),
      ...(state.userAgent ? { userAgent: state.userAgent } : {}),
      ...(state.locale ? { locale: state.locale } : {}),
      ...(state.timezoneId ? { timezoneId: state.timezoneId } : {}),
      ...(state.colorScheme ? { colorScheme: state.colorScheme } : {}),
      ...(state.extraHeaders && Object.keys(state.extraHeaders).length > 0
        ? { extraHTTPHeaders: state.extraHeaders }
        : {}),
    });
    const newPage = await newContext.newPage();
    state.context = newContext;
    state.pages = [newPage];
    state.activePageIndex = 0;
    state.page = newPage;
    this.attachPageListeners(state, newPage);
    newContext.on('page', (popup) => this.attachPopupHandlers(state, popup));

    await oldContext.close().catch(() => {});

    if (handle.lastUrl && handle.lastUrl !== 'about:blank') {
      await newPage.goto(handle.lastUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    }

    this.sessions.update(sessionId, {
      liveWindowOpen: false,
      status: 'running',
      currentUrl: newPage.url(),
    });
    this.sessions.recordAction(sessionId, {
      tool: 'live_window:sync',
      summary: `Live window closed — synced cookies back to session (${newPage.url()})`,
      delivery: 'headless',
      ok: true,
    });

    const frame = await this.captureFrame(state);
    if (frame) {
      state.lastFrameEmitTs = frame.ts;
      this.sessions.setSnapshot(sessionId, frame);
    }

    if (state.previewViewers > 0 || state.interactiveViewers > 0) {
      await this.syncScreencastMode(state);
    }

    return { ok: true, url: newPage.url() };
  }

  /**
   * Pull-based dev login: reads the password directly from macOS Keychain
   * inside the daemon, fills the login form, and submits. The plaintext
   * password is NEVER returned to the caller or logged.
   */
  async authLogin(
    sessionId: string,
    credentialId: string,
  ): Promise<{ ok: true; urlAfter: string; titleAfter: string; label: string }> {
    this.ensureNotPaused(sessionId);
    const state = this.getState(sessionId);
    const meta = this.vault.getMeta(credentialId);
    if (!meta) {
      throw new Error(`Dev credential not found: ${credentialId}`);
    }

    const currentOrigin = new URL(state.page.url()).origin;
    if (currentOrigin !== meta.origin) {
      throw new Error(
        `Origin mismatch: page is at ${currentOrigin}, credential belongs to ${meta.origin}`,
      );
    }

    if (!this.policies.isDevOriginAllowed(currentOrigin)) {
      throw new Error(
        `Origin ${currentOrigin} is not in allowedDevOrigins policy. Add it explicitly in the Observer to enable dev auto-login.`,
      );
    }

    if (!meta.autoApprove) {
      this.sessions.setStatus(sessionId, 'waiting_approval');
      const decision = await this.policies.requestApproval({
        sessionId,
        kind: 'browser_auth',
        target: currentOrigin,
        reason: `Fill saved dev login "${meta.label}" (${meta.username}) on ${currentOrigin}`,
        credentialId: meta.id,
      });
      this.sessions.setStatus(sessionId, 'running');

      if (decision === 'denied') {
        this.sessions.recordAction(sessionId, {
          tool: 'browser_auth_login',
          summary: `Denied dev login "${meta.label}" on ${currentOrigin}`,
          delivery: 'headless',
          ok: false,
          error: 'User denied dev login request',
        });
        throw new Error(`User denied dev login for ${currentOrigin}`);
      }
      if (decision === 'approved_remember') {
        await this.vault.setAutoApprove(meta.id, true);
      }
    }

    const { password } = await this.vault.getSecret(meta.id);

    const passwordLocator = meta.passwordSelector
      ? state.page.locator(meta.passwordSelector).first()
      : state.page.locator('input[type="password"]').first();

    const usernameLocator = meta.usernameSelector
      ? state.page.locator(meta.usernameSelector).first()
      : state.page
          .locator(
            'input[type="email"], input[name*="user" i], input[name*="email" i], input[name*="login" i], input[type="text"]',
          )
          .first();

    await usernameLocator.fill(meta.username, { timeout: 10_000 });
    await passwordLocator.fill(password, { timeout: 10_000 });

    const submitLocator = meta.submitSelector
      ? state.page.locator(meta.submitSelector).first()
      : state.page
          .locator(
            'button[type="submit"], input[type="submit"], button:has-text("Log in"), button:has-text("Sign in"), button:has-text("Войти")',
          )
          .first();

    const hasSubmit = (await submitLocator.count()) > 0;
    if (hasSubmit) {
      await Promise.all([
        state.page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {}),
        submitLocator.click({ timeout: 10_000 }),
      ]);
    } else {
      await Promise.all([
        state.page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {}),
        passwordLocator.press('Enter'),
      ]);
    }

    await state.page.waitForTimeout(300);
    const snap = await this.snapshot(sessionId, { includeImage: true });

    this.sessions.recordAction(sessionId, {
      tool: 'browser_auth_login',
      summary: `Signed in as "${meta.username}" (${meta.label}) on ${currentOrigin}`,
      delivery: 'headless',
      ok: true,
    });

    return {
      ok: true,
      urlAfter: snap.url,
      titleAfter: snap.title,
      label: meta.label,
    };
  }

  async saveProfile(sessionId: string, profileName: string): Promise<string> {
    const state = this.getState(sessionId);
    const safeName = sanitizeProfileName(profileName);
    await mkdir(this.profilesDir, { recursive: true, mode: 0o700 });
    const outPath = join(this.profilesDir, `${safeName}.json`);
    await state.context.storageState({ path: outPath });
    await chmod(outPath, 0o600).catch(() => {});
    state.profile = safeName;
    this.sessions.update(sessionId, { profile: safeName });
    this.sessions.recordAction(sessionId, {
      tool: 'save_profile',
      summary: `Saved cookies/localStorage to profile "${safeName}"`,
      delivery: 'headless',
      ok: true,
    });
    return outPath;
  }

  getCurrentUrl(sessionId: string): string | null {
    const state = this.states.get(sessionId);
    if (!state || state.page.isClosed()) return null;
    return state.page.url();
  }

  async closeSession(sessionId: string): Promise<void> {
    const state = this.states.get(sessionId);
    if (!state) return;
    this.states.delete(sessionId);
    if (state.refreshTimer) clearInterval(state.refreshTimer);
    await this.stopCdpSession(state);
    if (state.liveWindow) {
      state.liveWindow.finishing = true;
      clearInterval(state.liveWindow.syncTimer);
      await state.liveWindow.browser.close().catch(() => {});
      state.liveWindow = undefined;
    }
    try {
      await state.context.close();
    } catch {
      // Ignore close errors.
    }
    this.sessions.setStatus(sessionId, 'closed');
    this.sessions.recordAction(sessionId, {
      tool: 'browser_session_close',
      summary: 'Closed browser session',
      delivery: 'headless',
      ok: true,
    });
  }

  async shutdown(): Promise<void> {
    for (const id of Array.from(this.states.keys())) {
      await this.closeSession(id);
    }
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
  }
}
