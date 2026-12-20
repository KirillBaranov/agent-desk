import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { KeychainVault } from '../src/daemon/keychain-vault.js';

test('KeychainVault keeps password out of credentials.json and round-trips via macOS Keychain', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-desk-vault-'));
  const credentialsPath = join(dir, 'credentials.json');
  const serviceName = `agent-desk-test-${Date.now()}`;
  const vault = new KeychainVault({ credentialsPath, serviceName });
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
