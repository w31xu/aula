import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext, test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createRuntime } from '../../src/actor/runtime.ts';
import type { BehaviorFactory } from '../../src/actor/types.ts';

function setup(t: TestContext, behaviors: Record<string, BehaviorFactory>, mailboxCapacity = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'aula-return-'));
  const options = { database: join(dir, 'test.db'), behaviors, mailboxCapacity };
  const start = () => createRuntime(options);
  const r = start();
  t.after(async () => {
    await r.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { r, start, database: options.database };
}
async function until(isReady: () => boolean) {
  for (let i = 0; i < 1000; i++) {
    if (isReady()) {
      return;
    }
    await tick();
  }
  assert.fail('Expected delivery state');
}

test('a reserved result survives a held requester, stop and restart', async (t) => {
  const { r, start } = setup(t, {
    bot: () => async (_, ctx) => {
      const request = { receiver: worker, content: 'hello' };
      const one = ctx.request('a', request);
      assert.deepEqual(ctx.request('a', request), one);
      assert.throws(() => ctx.request('a', { ...request, content: 'other' }), /conflict/);
      assert.throws(() => ctx.request('b', { receiver: other, content: 'extra' }), /capacity/);
      isVerified = true;
      throw new Error('hold');
    },
    worker: () => async () => ({ type: 'reply', content: 'done' }),
  });
  let isVerified = false;
  const bot = r.spawn('a', 'bot');
  const worker = r.spawn('b', 'worker');
  const other = r.spawn('c', 'worker');
  r.send('one', { receiver: bot, content: 'start' });
  await until(
    () =>
      r.inspect(bot.id).pending === 1 &&
      r.inspect(bot.id).head?.status === 'processing' &&
      r.inspect(bot.id).reason === 'handler_failure',
  );
  assert.ok(isVerified);
  assert.equal(r.inspect(bot.id).outstanding, 1);
  assert.equal(r.inspect(other.id).occupancy, 0);
  await r.stop(bot.id);
  await r.shutdown();
  const next = start();
  t.after(() => next.shutdown());
  assert.equal(next.inspect(bot.id).outstanding, 1);
  const [head] = next.listUnresolved();
  assert.ok(head);
  next.resolve(head.message.id, head.revision, 'discard');
  assert.equal(next.inspect(bot.id).outstanding, 0);
});
for (const DECISION of ['complete', 'discard'] as const) {
  test(`a stopped bot receives one result on manual ${DECISION}`, async (t) => {
    const { r, database } = setup(t, {
      bot: () => async (_, ctx) => {
        ctx.request('ask', { receiver: worker, content: 'help' });
        throw new Error('hold');
      },
      worker: () => async () => {
        throw new Error('hold');
      },
    });
    const bot = r.spawn('a', 'bot');
    const worker = r.spawn('b', 'worker');
    r.send('one', { receiver: bot, content: 'start' });
    await until(() => r.listUnresolved().length === 2);
    await r.stop(bot.id);
    const head = r.listUnresolved().find((h) => h.message.receiver.id === worker.id);
    assert.ok(head);
    const resolve = () => r.resolve(head.message.id, head.revision, DECISION);
    resolve();
    assert.throws(resolve, /Stale/);
    assert.equal(r.inspect(bot.id).outstanding, 1);
    assert.equal(r.inspect(bot.id).pending, 1);
    assert.equal(r.inspect(bot.id).occupancy, 1);
    await r.shutdown();
    const db = new DatabaseSync(database);
    const row = db
      .prepare('SELECT outcome,in_reply_to FROM messages WHERE outcome IS NOT NULL')
      .get();
    assert.equal(row?.outcome, DECISION === 'complete' ? 'silent' : 'discarded');
    assert.equal(row?.in_reply_to, head.message.id);
    db.close();
  });
}
