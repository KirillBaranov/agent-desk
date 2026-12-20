import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeBuildStamp,
  getDaemonBaseUrl,
  loadConfig,
  type AgentDeskConfig,
} from '../shared/config.js';
import type { RpcResponse } from '../shared/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(__dirname, '..');

export interface HealthPayload {
  ok: boolean;
  pid?: number;
  port?: number;
  version?: string;
  buildStamp?: string;
  sessionsCount?: number;
}

export class DaemonClient {
  readonly config: AgentDeskConfig;
  readonly baseUrl: string;
  readonly localBuildStamp: string;
  private readonly daemonEntry: string;
  private cachedToken?: string;

  constructor(config: AgentDeskConfig = loadConfig()) {
    this.config = config;
    this.baseUrl = getDaemonBaseUrl(config);
    this.daemonEntry = resolve(distDir, 'daemon', 'index.js');
    this.localBuildStamp = computeBuildStamp(distDir);
  }

  async readToken(forceReload = false): Promise<string | undefined> {
    if (this.cachedToken && !forceReload) return this.cachedToken;
    try {
      const raw = await readFile(this.config.tokenPath, 'utf8');
      const trimmed = raw.trim();
      this.cachedToken = trimmed || undefined;
      return this.cachedToken;
    } catch {
      this.cachedToken = undefined;
      return undefined;
    }
  }

  async getHealth(): Promise<HealthPayload | null> {
    try {
      const resp = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (!resp.ok) return null;
      return (await resp.json()) as HealthPayload;
    } catch {
      return null;
    }
  }

  async isHealthy(): Promise<boolean> {
    return Boolean(await this.getHealth());
  }

  private async waitForStop(timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await this.isHealthy())) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async stopIfRunning(): Promise<boolean> {
    const health = await this.getHealth();
    if (!health) return false;

    const token = await this.readToken(true);
    try {
      await fetch(`${this.baseUrl}/rpc/call`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ method: 'daemon_shutdown', params: {} }),
        signal: AbortSignal.timeout(1500),
      });
    } catch {
      // Fallback to PID signal below.
    }

    await this.waitForStop(1800);
    if (await this.isHealthy()) {
      const pidFromHealth = health.pid;
      const pidFromFile = Number(
        (await readFile(this.config.pidPath, 'utf8').catch(() => '')).trim(),
      );
      const pid = pidFromHealth || (Number.isFinite(pidFromFile) && pidFromFile > 0 ? pidFromFile : 0);
      if (pid > 0) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          // Process may have exited.
        }
        await this.waitForStop(2000);
      }
    }
    this.cachedToken = undefined;
    return true;
  }

  async ensureRunning(timeoutMs = 6000): Promise<void> {
    const health = await this.getHealth();
    if (health) {
      const isStale =
        health.buildStamp !== undefined &&
        health.buildStamp !== this.localBuildStamp &&
        (health.sessionsCount ?? 0) === 0;
      if (!isStale) return;

      await this.stopIfRunning();
    }

    const child = spawn(process.execPath, [this.daemonEntry], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env },
    });
    child.unref();

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.isHealthy()) {
        await this.readToken(true);
        return;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(
      `Failed to start Agent Desk daemon at ${this.baseUrl} within ${timeoutMs}ms`,
    );
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    await this.ensureRunning();

    const sendOnce = async (forceReloadToken: boolean): Promise<Response> => {
      const token = await this.readToken(forceReloadToken);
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
    if (resp.status === 401) {
      resp = await sendOnce(true);
    }
    if (!resp.ok) {
      throw new Error(`Daemon RPC HTTP ${resp.status}`);
    }
    const payload = (await resp.json()) as RpcResponse<T>;
    if (!payload.ok) {
      throw new Error(payload.error || `RPC ${method} failed`);
    }
    return payload.result as T;
  }
}
