import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import type { DevCredentialMeta } from '../shared/types.js';

const execFileAsync = promisify(execFile);

export type SecurityRunner = (
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

const defaultSecurityRunner: SecurityRunner = async (args) => {
  if (process.platform !== 'darwin') {
    throw new Error(
      `macOS Keychain vault is unavailable on ${process.platform}. Use saved Playwright browser profiles or extraHeaders instead.`,
    );
  }
  const { stdout, stderr } = await execFileAsync('/usr/bin/security', args);
  return { stdout, stderr };
};

export interface SaveCredentialInput {
  id?: string;
  origin: string;
  label: string;
  username: string;
  password: string;
  autoApprove?: boolean;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
}

export interface KeychainVaultOptions {
  credentialsPath: string;
  serviceName: string;
  securityRunner?: SecurityRunner;
  onChange?: () => void;
}

function normalizeOrigin(raw: string): string {
  const parsed = new URL(raw);
  return parsed.origin;
}

/**
 * Stores credential metadata in credentials.json and stores passwords ONLY in
 * macOS Keychain via `/usr/bin/security`. Plaintext passwords are never
 * persisted to disk or returned from metadata queries.
 */
export class KeychainVault {
  private readonly credentialsPath: string;
  private readonly serviceName: string;
  private readonly runSecurity: SecurityRunner;
  private readonly onChange?: () => void;

  private items: DevCredentialMeta[] = [];

  constructor(options: KeychainVaultOptions) {
    this.credentialsPath = options.credentialsPath;
    this.serviceName = options.serviceName;
    this.runSecurity = options.securityRunner ?? defaultSecurityRunner;
    this.onChange = options.onChange;
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.credentialsPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.items = parsed.filter(
          (item): item is DevCredentialMeta =>
            item &&
            typeof item.id === 'string' &&
            typeof item.origin === 'string' &&
            typeof item.username === 'string',
        );
      } else {
        this.items = [];
      }
    } catch {
      this.items = [];
    }
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.credentialsPath), { recursive: true, mode: 0o700 });
    await writeFile(
      this.credentialsPath,
      JSON.stringify(this.items, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    );
    await chmod(this.credentialsPath, 0o600).catch(() => {});
    this.onChange?.();
  }

  list(originFilter?: string): DevCredentialMeta[] {
    if (!originFilter) {
      return this.items.map((item) => ({ ...item }));
    }
    const targetOrigin = normalizeOrigin(originFilter);
    return this.items
      .filter((item) => item.origin === targetOrigin)
      .map((item) => ({ ...item }));
  }

  getMeta(id: string): DevCredentialMeta | null {
    const found = this.items.find((item) => item.id === id);
    return found ? { ...found } : null;
  }

  async save(input: SaveCredentialInput): Promise<DevCredentialMeta> {
    const origin = normalizeOrigin(input.origin);
    const id = input.id?.trim() || `cred_${randomUUID().slice(0, 8)}`;

    await this.runSecurity([
      'add-generic-password',
      '-U',
      '-s',
      this.serviceName,
      '-a',
      id,
      '-w',
      input.password,
    ]);

    const existingIndex = this.items.findIndex((item) => item.id === id);
    const meta: DevCredentialMeta = {
      id,
      origin,
      label: input.label.trim() || `${input.username} @ ${origin}`,
      username: input.username,
      autoApprove: Boolean(input.autoApprove),
      usernameSelector: input.usernameSelector?.trim() || undefined,
      passwordSelector: input.passwordSelector?.trim() || undefined,
      submitSelector: input.submitSelector?.trim() || undefined,
      createdAt:
        existingIndex >= 0 ? this.items[existingIndex].createdAt : Date.now(),
    };

    if (existingIndex >= 0) {
      this.items[existingIndex] = meta;
    } else {
      this.items.push(meta);
    }

    await this.persist();
    return { ...meta };
  }

  async setAutoApprove(
    id: string,
    autoApprove: boolean,
  ): Promise<DevCredentialMeta | null> {
    const found = this.items.find((item) => item.id === id);
    if (!found) return null;
    found.autoApprove = autoApprove;
    await this.persist();
    return { ...found };
  }

  async getSecret(id: string): Promise<{ meta: DevCredentialMeta; password: string }> {
    const meta = this.getMeta(id);
    if (!meta) {
      throw new Error(`Credential not found: ${id}`);
    }
    const { stdout } = await this.runSecurity([
      'find-generic-password',
      '-s',
      this.serviceName,
      '-a',
      id,
      '-w',
    ]);
    return { meta, password: stdout.replace(/\r?\n$/, '') };
  }

  async remove(id: string): Promise<boolean> {
    const index = this.items.findIndex((item) => item.id === id);
    if (index < 0) return false;
    this.items.splice(index, 1);
    try {
      await this.runSecurity([
        'delete-generic-password',
        '-s',
        this.serviceName,
        '-a',
        id,
      ]);
    } catch {
      // Entry may already have been deleted from Keychain.
    }
    await this.persist();
    return true;
  }
}
