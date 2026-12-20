import { randomUUID } from 'node:crypto';
import type {
  ActionLogEntry,
  ClickMarker,
  HubEvent,
  SessionInfo,
  SessionKind,
  SessionStatus,
  SnapshotFrame,
} from '../shared/types.js';

const MAX_ACTIONS_PER_SESSION = 60;

export class SessionManager {
  private sessions = new Map<string, SessionInfo>();
  private snapshots = new Map<string, SnapshotFrame>();
  private actions = new Map<string, ActionLogEntry[]>();
  private listeners = new Set<(event: HubEvent) => void>();

  subscribe(listener: (event: HubEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: HubEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }

  create(params: {
    id?: string;
    kind: SessionKind;
    label?: string;
    clientName?: string;
    namespace?: string;
    profile?: string;
    currentUrl?: string;
    targetApp?: string;
    targetPid?: number;
    targetWindowId?: number;
  }): SessionInfo {
    const now = Date.now();
    const id = params.id ?? `${params.kind === 'browser' ? 'br' : 'dt'}_${randomUUID().slice(0, 8)}`;
    const session: SessionInfo = {
      id,
      kind: params.kind,
      label:
        params.label?.trim() ||
        (params.kind === 'browser' ? `Browser ${id.slice(-4)}` : `Desktop ${id.slice(-4)}`),
      clientName: params.clientName?.trim() || 'mcp-client',
      ...(params.namespace?.trim() ? { namespace: params.namespace.trim() } : {}),
      status: 'running',
      profile: params.profile,
      currentUrl: params.currentUrl,
      targetApp: params.targetApp,
      targetPid: params.targetPid,
      targetWindowId: params.targetWindowId,
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(id, session);
    this.actions.set(id, []);
    this.emit({ type: 'session_update', session: { ...session } });
    return { ...session };
  }

  get(sessionId: string): SessionInfo | null {
    const found = this.sessions.get(sessionId);
    return found ? { ...found } : null;
  }

  list(includeClosed = false, namespace?: string): SessionInfo[] {
    const items = Array.from(this.sessions.values());
    const ns = namespace?.trim();
    const filtered = items.filter((s) => {
      if (!includeClosed && s.status === 'closed') return false;
      if (ns && s.namespace !== ns) return false;
      return true;
    });
    return filtered
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => ({ ...s }));
  }

  update(
    sessionId: string,
    patch: Partial<Omit<SessionInfo, 'id' | 'kind' | 'createdAt'>>,
  ): SessionInfo | null {
    const found = this.sessions.get(sessionId);
    if (!found) return null;
    Object.assign(found, patch, { updatedAt: Date.now() });
    this.emit({ type: 'session_update', session: { ...found } });
    return { ...found };
  }

  setStatus(sessionId: string, status: SessionStatus, lastError?: string): SessionInfo | null {
    return this.update(sessionId, {
      status,
      ...(lastError !== undefined ? { lastError } : {}),
    });
  }

  setSnapshot(sessionId: string, frame: SnapshotFrame): void {
    this.snapshots.set(sessionId, frame);
    const session = this.sessions.get(sessionId);
    if (session) {
      session.lastSnapshotTs = frame.ts;
      session.updatedAt = Date.now();
    }
    this.emit({ type: 'snapshot', sessionId, frame });
  }

  getSnapshot(sessionId: string): SnapshotFrame | null {
    return this.snapshots.get(sessionId) ?? null;
  }

  recordAction(
    sessionId: string,
    params: {
      tool: string;
      summary: string;
      delivery?: ActionLogEntry['delivery'];
      ok: boolean;
      error?: string;
      marker?: ClickMarker;
    },
  ): ActionLogEntry {
    const entry: ActionLogEntry = {
      id: `act_${randomUUID().slice(0, 8)}`,
      ts: Date.now(),
      tool: params.tool,
      summary: params.summary,
      delivery: params.delivery,
      ok: params.ok,
      error: params.error,
      marker: params.marker,
    };
    let list = this.actions.get(sessionId);
    if (!list) {
      list = [];
      this.actions.set(sessionId, list);
    }
    list.push(entry);
    if (list.length > MAX_ACTIONS_PER_SESSION) {
      list.splice(0, list.length - MAX_ACTIONS_PER_SESSION);
    }
    const session = this.sessions.get(sessionId);
    if (session) {
      session.updatedAt = entry.ts;
      if (!params.ok && params.error) {
        session.lastError = params.error;
      }
    }
    this.emit({ type: 'action', sessionId, entry });
    return entry;
  }

  getActions(sessionId: string, limit = 25): ActionLogEntry[] {
    const list = this.actions.get(sessionId) ?? [];
    return list.slice(-limit).map((item) => ({ ...item }));
  }

  activeCount(): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.status !== 'closed') count += 1;
    }
    return count;
  }
}
