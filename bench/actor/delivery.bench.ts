import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createRuntime } from '../../src/actor/runtime.ts';
import { database, SAMPLES } from '../fixture.ts';

for (const MODE of ['direct', 'delegated']) {
  test(`${MODE} request`, async ({ bench, onTestFinished }) => {
    let key = '';
    let done = Promise.withResolvers<void>();
    const runtime = createRuntime({
      database: database(onTestFinished),
      behaviors: {
        bot: () => async (message, ctx) => {
          if (message.outcome) {
            return { type: 'reply', content: message.content };
          }
          ctx.request('work', { receiver: worker, content: message.content });
          return { type: 'defer' };
        },
        worker: () => async (message) => ({ type: 'reply', content: message.content }),
      },
      onChange() {
        if (key && runtime.request(key)?.status === 'completed') {
          done.resolve();
        }
      },
    });
    onTestFinished(() => runtime.shutdown());
    const worker = runtime.spawn('worker', 'worker');
    const receiver = MODE === 'direct' ? worker : runtime.spawn('bot', 'bot');
    let count = 0;
    await bench('send to completion', async () => {
      key = String(++count);
      done = Promise.withResolvers<void>();
      runtime.send(key, { receiver, content: key });
      await done.promise;
    }).run({ ...SAMPLES, iterations: 400 });
    for (let i = 1; i <= count; i++) {
      assert.equal(runtime.request(String(i))?.reply, String(i));
    }
    assert.equal(runtime.inspect(receiver.id).outstanding, 0);
  });
}
