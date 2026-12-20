export type SessionKind = 'browser' | 'desktop';
export type SessionStatus = 'running' | 'paused' | 'waiting_approval' | 'waiting_human' | 'closed';
export type StreamMode = 'preview' | 'interactive';
export type DevicePreset = 'mobile' | 'tablet' | 'desktop';
export type ColorScheme = 'light' | 'dark' | 'no-preference';
export type HandoffKind = 'login' | '2fa' | 'captcha' | 'review' | 'desktop_action';
export type HandoffStatus = 'pending' | 'completed' | 'cancelled';

export interface HandoffRequest {
  id: string;
  sessionId: string;
  kind: HandoffKind;
  title: string;
  instructions: string;
  blocking: boolean;
  status: HandoffStatus;
  savedProfile?: string;
  urlAfter?: string;
  createdAt: number;
  resolvedAt?: number;
}

export interface ClickMarker {
  x: number;
  y: number;
  width?: number;
  height?: number;
}

export interface SnapshotFrame {
  ts: number;
  mimeType: 'image/jpeg' | 'image/png';
  dataBase64: string;
  width: number;
  height: number;
  marker?: ClickMarker;
}

export interface ActionLogEntry {
  id: string;
  ts: number;
  tool: string;
  summary: string;
  delivery?: 'headless' | 'background' | 'foreground' | 'ax';
  ok: boolean;
  error?: string;
  marker?: ClickMarker;
}

export interface ConsoleErrorEntry {
  ts: number;
  type: 'console' | 'pageerror';
  text: string;
}

export interface NetworkErrorEntry {
  ts: number;
  status: number;
  method: string;
  url: string;
}

export interface LayoutElementInfo {
  selector: string;
  tag: string;
  text: string;
  rect: { x: number; y: number; width: number; height: number };
  scrollWidth: number;
  clientWidth: number;
  overflowRightPx: number;
  computedStyles: Record<string, string>;
}

export interface LayoutAuditResult {
  sessionId: string;
  url: string;
  viewport: { width: number; height: number };
  documentScrollWidth: number;
  horizontalOverflowPx: number;
  overflowingElements: Array<{
    selector: string;
    tag: string;
    text: string;
    right: number;
    left: number;
    overflowRightPx: number;
  }>;
  clippedTexts: Array<{
    selector: string;
    text: string;
    scrollWidth: number;
    clientWidth: number;
  }>;
  brokenImages: Array<{
    src: string;
    alt: string;
  }>;
  headerOverlaps: Array<{
    a: string;
    b: string;
    overlapWidth: number;
    overlapHeight: number;
  }>;
  networkErrors: NetworkErrorEntry[];
  consoleErrors: ConsoleErrorEntry[];
  target?: LayoutElementInfo;
  cropImage?: SnapshotFrame;
}

export interface SessionInfo {
  id: string;
  kind: SessionKind;
  label: string;
  clientName: string;
  namespace?: string;
  status: SessionStatus;
  profile?: string;
  currentUrl?: string;
  pageTitle?: string;
  viewport?: { width: number; height: number };
  viewportLocked?: boolean;
  locale?: string;
  colorScheme?: ColorScheme;
  targetApp?: string;
  targetPid?: number;
  targetWindowId?: number;
  liveWindowOpen?: boolean;
  humanActionsCount?: number;
  lastHumanActionTs?: number;
  lastSnapshotTs?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export type ApprovalKind = 'desktop_app' | 'browser_auth';
export type ApprovalStatus =
  | 'pending'
  | 'approved_once'
  | 'approved_remember'
  | 'denied';
export type ApprovalDecision =
  | 'approved_once'
  | 'approved_remember'
  | 'denied';

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  kind: ApprovalKind;
  target: string;
  reason: string;
  credentialId?: string;
  status: ApprovalStatus;
  createdAt: number;
  resolvedAt?: number;
}

export interface DevCredentialMeta {
  id: string;
  origin: string;
  label: string;
  username: string;
  autoApprove: boolean;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  createdAt: number;
}

export interface PolicyConfig {
  trustedApps: string[];
  deniedApps: string[];
  allowedDevOrigins: string[];
}

export interface DesktopDriverStatus {
  installed: boolean;
  platform?: string;
  binaryPath: string;
  connected: boolean;
  accessibility?: boolean;
  screenRecording?: boolean;
  toolsCount: number;
  lastError?: string;
  hint?: string;
}

export interface ObserverStatePayload {
  daemon: {
    pid: number;
    port: number;
    version?: string;
    buildStamp?: string;
    authToken?: string;
    uptimeMs: number;
    focusOwner: string | null;
    focusQueueLength: number;
  };
  desktopDriver: DesktopDriverStatus;
  sessions: SessionInfo[];
  selectedSessionId: string | null;
  snapshot: SnapshotFrame | null;
  sessionThumbnails?: Record<string, SnapshotFrame | null>;
  actions: ActionLogEntry[];
  approvals: ApprovalRequest[];
  handoffs: HandoffRequest[];
  credentials: DevCredentialMeta[];
  policies: PolicyConfig;
  profiles: string[];
}

export interface BrowserElementRef {
  ref: string;
  role: string;
  name: string;
  value?: string;
  type?: string;
  href?: string;
  disabled?: boolean;
  inShadow?: boolean;
  frameName?: string;
  box: { x: number; y: number; width: number; height: number };
}

export interface DownloadEntry {
  id: string;
  filename: string;
  path: string;
  url: string;
  sizeBytes: number;
  ts: number;
  error?: string;
}

export interface BrowserTabInfo {
  index: number;
  url: string;
  title: string;
  active: boolean;
}

export type InteractiveInputEvent =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right'; clickCount?: number }
  | { type: 'mousedown'; x: number; y: number; button?: 'left' | 'right' }
  | { type: 'mouseup'; x: number; y: number; button?: 'left' | 'right' }
  | { type: 'mousemove'; x: number; y: number }
  | { type: 'insertText'; text: string }
  | { type: 'type'; text: string }
  | { type: 'key'; key: string }
  | { type: 'wheel'; deltaX: number; deltaY: number; x?: number; y?: number };

export interface BrowserSnapshotResult {
  sessionId: string;
  url: string;
  title: string;
  viewport?: { width: number; height: number };
  tabs?: BrowserTabInfo[];
  downloads?: DownloadEntry[];
  evalResult?: unknown;
  elements: BrowserElementRef[];
  consoleErrors: ConsoleErrorEntry[];
  networkErrors?: NetworkErrorEntry[];
  snapshot?: SnapshotFrame;
}

export type SessionControlAction =
  | 'pause'
  | 'resume'
  | 'kill'
  | 'save_profile'
  | 'take_over'
  | 'finish_live_window';

export interface RpcRequest {
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcResponse<T = unknown> {
  ok: boolean;
  result?: T;
  error?: string;
}

export type HubEvent =
  | { type: 'session_update'; session: SessionInfo }
  | { type: 'snapshot'; sessionId: string; frame: SnapshotFrame }
  | { type: 'action'; sessionId: string; entry: ActionLogEntry }
  | { type: 'approval'; approval: ApprovalRequest }
  | { type: 'handoff'; handoff: HandoffRequest }
  | { type: 'focus'; owner: string | null; queueLength: number }
  | { type: 'credentials_changed' }
  | { type: 'policies_changed' };
