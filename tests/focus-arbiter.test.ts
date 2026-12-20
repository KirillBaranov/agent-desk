import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FocusArbiter } from '../src/daemon/focus-arbiter.js';

test('FocusArbiter serializes concurrent leases and restores previous frontmost app', async () => {
  let frontmost = 'VSCode';
  const activations: string[] = [];
  const events: string[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const arbiter = new FocusArbiter({
    restoreFrontmost: true,
    controller: {
      async getFrontmostApp() {
        return frontmost;
      },
      async activateApp(name) {
        activations.push(name);
        frontmost = name;
      },
    },
  });

  const job = (id: string, delayMs: number, simulatedApp: string) =>
    arbiter.withFocusLease(id, async () => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      events.push(`start:${id}`);
      frontmost = simulatedApp;
      await new Promise((r) => setTimeout(r, delayMs));
      events.push(`end:${id}`);
      inFlight -= 1;
      return id;
    });

  const results = await Promise.all([
    job('agent-1', 40, 'LuLu'),
    job('agent-2', 20, 'System Settings'),
  ]);

  assert.deepEqual(results, ['agent-1', 'agent-2']);
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(events, ['start:agent-1', 'end:agent-1', 'start:agent-2', 'end:agent-2']);
  assert.equal(frontmost, 'VSCode');
  assert.deepEqual(activations, ['VSCode', 'VSCode']);
});
