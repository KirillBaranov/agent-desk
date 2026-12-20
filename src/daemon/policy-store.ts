import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  ApprovalDecision,
  ApprovalKind,
  ApprovalRequest,
  PolicyConfig,
} from '../shared/types.js';

export const DEFAULT_POLICIES: PolicyConfig = {
  trustedApps: [],
  deniedApps: [
    '1Password',
    '1Password 7',
    'Keychain Access',
    'Passwords',
    'Bitwarden',
    'KeePassXC',
  ],
  allowedDevOrigins: [
    'http://localhost:*',
    'https://localhost:*',
    'http://127.0.0.1:*',
    'https://127.0.0.1:*',
    'http://*.local:*',
    'http://*.local',
  ],
};

function matchesOriginPattern(origin: string, pattern: string): boolean {
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }

  const trimmed = pattern.trim().toLowerCase();
  if (!trimmed) return false;

  const escaped = trimmed
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  const regex = new RegExp(`^${escaped}$`, 'i');

  const normalizedOrigin = parsedOrigin.origin.toLowerCase();
  if (regex.test(normalizedOrigin)) return true;

  // Allow default ports to match wildcard port patterns like http://localhost:*
  const withDefaultPort =
    parsedOrigin.port === ''
      ? `${parsedOrigin.protocol}//${parsedOrigin.hostname}:${parsedOrigin.protocol === 'https:' ? '443' : '80'}`
      : normalizedOrigin;
  return regex.test(withDefaultPort.toLowerCase());
}

function normalizeAppToken(value: string): string {
  return value.trim().toLowerCase();
}

export interface PolicyStoreOptions {
  policiesPath: string;
  onApprovalChange?: (approval: ApprovalRequest) => void;
  onPoliciesChange?: () => void;
}

interface PendingWaiter {
  approval: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
  timer: NodeJS.Timeout;
}

export class PolicyStore {
  private readonly policiesPath: string;
  private readonly onApprovalChange?: (approval: ApprovalRequest) => void;
  private readonly onPoliciesChange?: () => void;

  private policies: PolicyConfig = structuredClone(DEFAULT_POLICIES);
  private approvals = new Map<string, ApprovalRequest>();
  private waiters = new Map<string, PendingWaiter>();

  constructor(options: PolicyStoreOptions) {
    this.policiesPath = options.policiesPath;
    this.onApprovalChange = options.onApprovalChange;
    this.onPoliciesChange = options.onPoliciesChange;
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.policiesPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PolicyConfig>;
      this.policies = {
        trustedApps: Array.isArray(parsed.trustedApps)
          ? parsed.trustedApps.filter((v): v is string => typeof v === 'string')
          : [...DEFAULT_POLICIES.trustedApps],
        deniedApps: Array.isArray(parsed.deniedApps)
          ? parsed.deniedApps.filter((v): v is string => typeof v === 'string')
          : [...DEFAULT_POLICIES.deniedApps],
        allowedDevOrigins: Array.isArray(parsed.allowedDevOrigins)
          ? parsed.allowedDevOrigins.filter((v): v is string => typeof v === 'string')
          : [...DEFAULT_POLICIES.allowedDevOrigins],
      };
    } catch {
      this.policies = structuredClone(DEFAULT_POLICIES);
    }
  }

  async save(): Promise<void> {
    await mkdir(dirname(this.policiesPath), { recursive: true, mode: 0o700 });
    await writeFile(
      this.policiesPath,
      JSON.stringify(this.policies, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    );
    await chmod(this.policiesPath, 0o600).catch(() => {});
    this.onPoliciesChange?.();
  }

  getPolicies(): PolicyConfig {
    return structuredClone(this.policies);
  }

  isAppDenied(appNameOrBundle: string): boolean {
    const token = normalizeAppToken(appNameOrBundle);
    return this.policies.deniedApps.some(
      (entry) => normalizeAppToken(entry) === token,
    );
  }

  isAppTrusted(appNameOrBundle: string): boolean {
    const token = normalizeAppToken(appNameOrBundle);
    return this.policies.trustedApps.some(
      (entry) => normalizeAppToken(entry) === token,
    );
  }

  async trustApp(appNameOrBundle: string): Promise<void> {
    const trimmed = appNameOrBundle.trim();
    if (!trimmed || this.isAppTrusted(trimmed)) return;
    this.policies.trustedApps.push(trimmed);
    await this.save();
  }

  async untrustApp(appNameOrBundle: string): Promise<void> {
    const token = normalizeAppToken(appNameOrBundle);
    const next = this.policies.trustedApps.filter(
      (entry) => normalizeAppToken(entry) !== token,
    );
    if (next.length !== this.policies.trustedApps.length) {
      this.policies.trustedApps = next;
      await this.save();
    }
  }

  isDevOriginAllowed(origin: string): boolean {
    return this.policies.allowedDevOrigins.some((pattern) =>
      matchesOriginPattern(origin, pattern),
    );
  }

  async addAllowedDevOrigin(originOrPattern: string): Promise<void> {
    const trimmed = originOrPattern.trim();
    if (!trimmed) return;
    if (
      !this.policies.allowedDevOrigins.some(
        (existing) => existing.toLowerCase() === trimmed.toLowerCase(),
      )
    ) {
      this.policies.allowedDevOrigins.push(trimmed);
      await this.save();
    }
  }

  async removeAllowedDevOrigin(originOrPattern: string): Promise<void> {
    const token = originOrPattern.trim().toLowerCase();
    const next = this.policies.allowedDevOrigins.filter(
      (existing) => existing.toLowerCase() !== token,
    );
    if (next.length !== this.policies.allowedDevOrigins.length) {
      this.policies.allowedDevOrigins = next;
      await this.save();
    }
  }

  listApprovals(includeResolved = false): ApprovalRequest[] {
    const items = Array.from(this.approvals.values());
    const filtered = includeResolved
      ? items
      : items.filter((a) => a.status === 'pending');
    return filtered.sort((a, b) => b.createdAt - a.createdAt);
  }

  requestApproval(
    params: {
      sessionId: string;
      kind: ApprovalKind;
      target: string;
      reason: string;
      credentialId?: string;
    },
    timeoutMs = 120_000,
  ): Promise<ApprovalDecision> {
    const approval: ApprovalRequest = {
      id: `apr_${randomUUID().slice(0, 8)}`,
      sessionId: params.sessionId,
      kind: params.kind,
      target: params.target,
      reason: params.reason,
      credentialId: params.credentialId,
      status: 'pending',
      createdAt: Date.now(),
    };

    this.approvals.set(approval.id, approval);
    this.onApprovalChange?.(structuredClone(approval));

    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiters.has(approval.id)) {
          this.resolveApproval(approval.id, 'denied');
        }
      }, timeoutMs);
      timer.unref?.();

      this.waiters.set(approval.id, { approval, resolve, timer });
    });
  }

  async resolveApproval(
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<ApprovalRequest | null> {
    const approval = this.approvals.get(approvalId);
    if (!approval) return null;

    approval.status = decision;
    approval.resolvedAt = Date.now();

    if (decision === 'approved_remember') {
      if (approval.kind === 'desktop_app') {
        await this.trustApp(approval.target);
      } else if (approval.kind === 'browser_auth') {
        await this.addAllowedDevOrigin(approval.target);
      }
    }

    const waiter = this.waiters.get(approvalId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.delete(approvalId);
      waiter.resolve(decision);
    }

    this.onApprovalChange?.(structuredClone(approval));
    return structuredClone(approval);
  }
}
