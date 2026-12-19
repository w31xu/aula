import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { test } from 'vitest';
import { requests } from '../../src/server/requests.ts';
import { createWaiters } from '../../src/server/wait.ts';
import { backlog, SAMPLES } from '../fixture.ts';

for (const [HISTORY, COUNT, DEPTH] of [
  [0, 20, 1],
  [1000, 20, 1],
  [10000, 20, 1],
  [10000, 1, 1],
  [10000, 100, 1],
  [10000, 20, 4],
  [10000, 20, 8],
] as const) {
  test(`${HISTORY} completed, waiters=${COUNT}, depth=${DEPTH}`, async ({
    bench,
    onTestFinished,
  }) => {
    const { runtime } = backlog(onTestFinished, HISTORY, DEPTH);
    const waiters = createWaiters();
    const route = requests(
      runtime,
      waiters,
      () => {},
      (id) => id,
    );
    const clients = Array.from({ length: COUNT }, () => new AbortController());
    const pending = clients.map(({ signal }, i) => {
      const url = new URL(`http://localhost/requests/job${i}?wait`);
      const response = route({ url, signal, method: 'GET', body: {} });
      assert.ok(response instanceof Promise);
      return response;
    });
    const settled = Promise.allSettled(pending);
    onTestFinished(async () => {
      for (const client of clients) {
        client.abort();
      }
      for (const result of await settled) {
        assert.equal(result.status, 'rejected');
        assert.match(result.reason.message, /Wait cancelled/);
      }
    });
    await bench('notify', waiters.notify).run(SAMPLES);
    await bench('notify, inspect and yield', async () => {
      const next = tick();
      waiters.notify();
      runtime.inspect('a0');
      await next;
    }).run(SAMPLES);
  });
}
