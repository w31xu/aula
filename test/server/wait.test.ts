import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRuntime } from '../../src/actor/runtime.ts';
import { requests } from '../../src/server/requests.ts';
import { createWaiters } from '../../src/server/wait.ts';
import { installation } from './fixture.ts';

for (const MODE of ['held', 'failed', 'stopped']) {
  test(`a deferred waiter reports the downstream agent when ${MODE}`, {
    timeout: 3000,
  }, async (t) => {
    const waiters = createWaiters();
    const runtime = createRuntime({
      database: join(installation(t).paths.home, 'test.db'),
      onChange: waiters.notify,
      behaviors: {
        bot: () => async (_, ctx) => {
          ctx.request('ask', { receiver: worker, content: 'work' });
          if (MODE === 'stopped') {
            await runtime.stop(worker.id);
          }
          return { type: 'defer' };
        },
        worker: () => {
          if (MODE === 'failed') {
            throw new Error('missing');
          }
          return async () => {
            throw new Error('held');
          };
        },
      },
    });
    t.after(() => runtime.shutdown());
    const bot = runtime.spawn('bot', 'bot');
    const worker = runtime.spawn('worker', 'worker');
    runtime.send('req', { receiver: bot, content: 'input' });
    const route = requests(runtime, waiters, () => {});
    const command = {
      method: 'GET',
      url: new URL('http://localhost/requests/req?wait'),
      body: {},
      signal: new AbortController().signal,
    };
    const pending = route(command);
    const result = await pending;
    assert.ok('blocker' in result);
    assert.equal(result.blocker, worker.id);
    assert.equal(result.head.id, runtime.inspect(worker.id).head?.id);
    command.url.search = '';
    assert.deepEqual(route(command), result);
    if (MODE === 'held') {
      runtime.resolve(result.head.id, result.head.revision, 'retry');
      const resumed = route(command);
      assert.ok('status' in resumed);
      assert.equal(resumed.status, 'pending');
      command.url.search = '?wait';
      const retried = await route(command);
      assert.ok('head' in retried);
      assert.equal(retried.head.attempt, 2);
    }
  });
}
