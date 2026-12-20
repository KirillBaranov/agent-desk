import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { KeychainVault, type SecurityRunner } from '../src/daemon/keychain-vault.js';

function createMemorySecurityRunner(): SecurityRunner {
  const store = new Map<string, string>();
  return async (args) => {
    const cmd = args[0];
    const acctIdx = args.indexOf('-a');
    const id = acctIdx >= 0 ? args[acctIdx + 1] : '';
    if (cmd === 'add-generic-password') {
      const wIdx = args.indexOf('-w');
      store.set(id, args[wIdx + 1]);
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'find-generic-password') {
      if (!store.has(id)) {
        throw new Error(`Item not found: ${id}`);
      }
      return { stdout: `${store.get(id)}\n`, stderr: '' };
    }
    if (cmd === 'delete-generic-password') {
      store.delete(id);
      return { stdout: '', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
}

test('KeychainVault keeps password out of credentials.json and round-trips secrets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-desk-vault-'));
  const credentialsPath = join(dir, 'credentials.json');
  const serviceName = `agent-desk-test-${Date.now()}`;
  const useMemoryRunner = process.platform !== 'darwin' || process.env.CI === 'true';
  const vault = new KeychainVault({
    credentialsPath,
    serviceName,
    ...(useMemoryRunner ? { securityRunner: createMemorySecurityRunner() } : {}),
  });
  const secretValue = 'super-secret-dev-pw-123';

  let savedId: string | undefined;
  try {
    await vault.load();
    const meta = await vault.save({
      origin: 'http://localhost:3999',
      label: 'Test Admin',
      username: 'admin',
      password: secretValue,
      autoApprove: true,
    });
    savedId = meta.id;

    // Metadata on disk must NEVER include password
    const rawJson = await readFile(credentialsPath, 'utf8');
    assert.equal(rawJson.includes(secretValue), false);
    assert.equal(JSON.stringify(vault.list()).includes(secretValue), false);

    // Round-trip secret lookup works
    const secret = await vault.getSecret(meta.id);
    assert.equal(secret.password, secretValue);
    assert.equal(secret.meta.username, 'admin');

    // Origin filter works
    assert.equal(vault.list('http://localhost:3999').length, 1);
    assert.equal(vault.list('http://localhost:4000').length, 0);

    // Remove cleans up Keychain entry
    const removed = await vault.remove(meta.id);
    assert.equal(removed, true);
    savedId = undefined;
    assert.equal(vault.list().length, 0);
  } finally {
    if (savedId) {
      await vault.remove(savedId).catch(() => {});
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('KeychainVault propagates backend errors without writing metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-desk-vault-err-'));
  const credentialsPath = join(dir, 'credentials.json');
  const vault = new KeychainVault({
    credentialsPath,
    serviceName: 'test-err-svc',
    securityRunner: async () => {
      throw new Error('macOS Keychain vault is unavailable on linux');
    },
  });

  try {
    await vault.load();
    await assert.rejects(
      () =>
        vault.save({
          origin: 'http://localhost:3000',
          label: 'Fail Save',
          username: 'admin',
          password: 'secret',
        }),
      /unavailable/i,
    );
    assert.equal(vault.list().length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
