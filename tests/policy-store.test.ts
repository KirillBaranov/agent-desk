import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PolicyStore } from '../src/daemon/policy-store.js';

test('PolicyStore guards prod origins and remembers approved desktop apps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-desk-policy-'));
  try {
    const policiesPath = join(dir, 'policies.json');
    const store = new PolicyStore({ policiesPath });
    await store.load();

    // Default dev origins allowed
    assert.equal(store.isDevOriginAllowed('http://localhost:3000'), true);
    assert.equal(store.isDevOriginAllowed('http://127.0.0.1:8080'), true);
    assert.equal(store.isDevOriginAllowed('http://stand.local:4000'), true);
    assert.equal(store.isDevOriginAllowed('http://my-app.local'), true);

    // Production origins blocked by default
    assert.equal(store.isDevOriginAllowed('https://github.com'), false);
    assert.equal(store.isDevOriginAllowed('https://bank.example.com'), false);

    // Default denied password managers
    assert.equal(store.isAppDenied('1Password'), true);
    assert.equal(store.isAppDenied('Keychain Access'), true);
    assert.equal(store.isAppTrusted('LuLu'), false);

    // Pending approval resolves and persists trusted app when remembered
    const decisionPromise = store.requestApproval({
      sessionId: 'dt_test1',
      kind: 'desktop_app',
      target: 'LuLu',
      reason: 'Click Allow in LuLu',
    });

    const pending = store.listApprovals(false);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].target, 'LuLu');

    await store.resolveApproval(pending[0].id, 'approved_remember');
    const decision = await decisionPromise;
    assert.equal(decision, 'approved_remember');
    assert.equal(store.isAppTrusted('LuLu'), true);
    assert.equal(store.listApprovals(false).length, 0);

    // Reload from disk verifies persistence
    const reloaded = new PolicyStore({ policiesPath });
    await reloaded.load();
    assert.equal(reloaded.isAppTrusted('LuLu'), true);

    // Revoke app trust and add/remove dev origin
    await reloaded.untrustApp('LuLu');
    assert.equal(reloaded.isAppTrusted('LuLu'), false);
    await reloaded.addAllowedDevOrigin('http://dev.internal:8080');
    assert.equal(reloaded.isDevOriginAllowed('http://dev.internal:8080'), true);
    await reloaded.removeAllowedDevOrigin('http://dev.internal:8080');
    assert.equal(reloaded.isDevOriginAllowed('http://dev.internal:8080'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
