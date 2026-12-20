import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface AgentDeskConfig {
  dataDir: string;
  profilesDir: string;
  downloadsDir: string;
  tracesDir: string;
  policiesPath: string;
  credentialsPath: string;
  pidPath: string;
  tokenPath: string;
  host: string;
  port: number;
  allowedOrigins: string[];
  cuaDriverBin: string;
  keychainService: string;
  sessionIdleTtlMs: number;
  browserProxy?: string;
  browserProxyBypass: string;
}

export function loadConfig(): AgentDeskConfig {
  const dataDir =
    process.env.AGENT_DESK_DATA_DIR || join(homedir(), '.agent-desk');
  const rawPort = Number(process.env.AGENT_DESK_PORT || '47821');
  const port = Number.isFinite(rawPort) && rawPort > 0 ? rawPort : 47821;
  const host = process.env.AGENT_DESK_HOST || '127.0.0.1';
  const cuaDriverBin =
    process.env.CUA_DRIVER_BIN || join(homedir(), '.local', 'bin', 'cua-driver');
  const rawTtl = Number(process.env.AGENT_DESK_SESSION_TTL_MS ?? String(30 * 60 * 1000));
  const sessionIdleTtlMs =
    Number.isFinite(rawTtl) && rawTtl >= 0 ? rawTtl : 30 * 60 * 1000;
  const browserProxy = process.env.AGENT_DESK_PROXY?.trim() || undefined;
  const browserProxyBypass =
    process.env.AGENT_DESK_PROXY_BYPASS?.trim() || 'localhost,127.0.0.1,*.local';
  const allowedOrigins = (process.env.AGENT_DESK_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    dataDir,
    profilesDir: join(dataDir, 'profiles'),
    downloadsDir: join(dataDir, 'downloads'),
    tracesDir: join(dataDir, 'traces'),
    policiesPath: join(dataDir, 'policies.json'),
    credentialsPath: join(dataDir, 'credentials.json'),
    pidPath: join(dataDir, 'daemon.pid'),
    tokenPath: join(dataDir, 'auth-token'),
    host,
    port,
    allowedOrigins,
    cuaDriverBin,
    keychainService:
      process.env.AGENT_DESK_KEYCHAIN_SERVICE || 'agent-desk-dev-vault',
    sessionIdleTtlMs,
    browserProxy,
    browserProxyBypass,
  };
}

export function getPackageVersion(distDir: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(distDir, '..', 'package.json'), 'utf8')) as {
      version?: string;
    };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function computeBuildStamp(distDir: string): string {
  const version = getPackageVersion(distDir);
  try {
    const serverStat = statSync(join(distDir, 'daemon', 'server.js'));
    return `${version}:${Math.round(serverStat.mtimeMs)}`;
  } catch {
    return `${version}:dev`;
  }
}

export function getDaemonBaseUrl(cfg: Pick<AgentDeskConfig, 'host' | 'port'>): string {
  return `http://${cfg.host}:${cfg.port}`;
}
