import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import { type TestContext, test } from 'vitest';
import { createRuntime } from '../../src/actor/runtime.ts';
import type { BehaviorFactory } from '../../src/actor/types.ts';

function setup(t: TestContext, behaviors: Record<string, BehaviorFactory>, mailboxCapacity = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'aula-return-'));
  const options = { database: join(dir, 'test.db'), behaviors, mailboxCapacity };
  const start = () => createRuntime(options);
  const r = start();
  t.onTestFinished(async () => {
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

test('only collaboration requests reserve capacity until their results are consumed', async (t) => {
  const { r } = setup(t, {
    bot: () => async (message, ctx) => {
      if (message.outcome) {
        throw new Error('Hold the result');
      }
      ctx.send('notice', { receiver: observer, content: 'notice' });
      ctx.request('work', { receiver: worker, content: 'question' });
      return { type: 'defer' };
    },
    observer: () => async () => {
      throw new Error('Hold the notice');
    },
    worker: () => async () => ({ type: 'reply', content: 'answer' }),
  });
  const bot = r.spawn('bot', 'bot');
  const observer = r.spawn('observer', 'observer');
  const worker = r.spawn('worker', 'worker');
  r.send('start', { receiver: bot, content: 'start' });
  await until(() => r.listUnresolved().length === 2);
  const result = r.listUnresolved().find((item) => item.message.outcome === 'reply');
  assert.ok(result);
  assert.equal(r.inspect(bot.id).outstanding, 1);
  assert.equal(r.inspect(worker.id).outstanding, 0);
  r.resolve(result.message.id, result.revision, 'complete');
  assert.equal(r.inspect(observer.id).occupancy, 1);
  assert.equal(r.inspect(bot.id).outstanding, 0);
});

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
  t.onTestFinished(() => next.shutdown());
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

test('defer frees the ordinary slot, keeps FIFO and retries only the held result', async (t) => {
  const seen: string[] = [];
  const attempts: number[] = [];
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const { r, start } = setup(t, {
    bot: () => async (m, ctx) => {
      attempts.push(ctx.attempt);
      seen.push(m.content);
      if (m.outcome) {
        assert.throws(() => ctx.request('more', { receiver: worker, content: 'more' }), /capacity/);
        if (seen.length === 3) {
          return { type: 'defer' };
        }
        return { type: 'reply', content: `${m.originalContent} answered` };
      }
      if (m.content === 'first') {
        ctx.request('ask', { receiver: worker, content: 'work' });
        return { type: 'defer' };
      }
      return;
    },
    worker: () => async () => {
      calls++;
      await gate.promise;
      return { type: 'reply', content: 'result' };
    },
  });
  const bot = r.spawn('b', 'bot');
  const worker = r.spawn('w', 'worker');
  r.send('one', { receiver: bot, content: 'first' });
  await until(() => calls === 1);
  gate.resolve();
  assert.equal(r.request('one')?.status, 'deferred');
  assert.equal(r.inspect(bot.id).occupancy, 0);
  r.send('two', { receiver: bot, content: 'second' });
  await until(() => r.listUnresolved().length === 1);
  assert.deepEqual(seen, ['first', 'second', 'result']);
  await r.shutdown();
  const next = start();
  t.onTestFinished(() => next.shutdown());
  const [held] = next.listUnresolved();
  assert.ok(held);
  assert.equal(next.inspect(bot.id).outstanding, 1);
  next.resolve(held.message.id, held.revision, 'retry');
  await until(() => next.request('one')?.status === 'completed');
  assert.equal(next.request('one')?.reply, 'first answered');
  assert.equal(next.request('two')?.reply, null);
  assert.equal(next.inspect(bot.id).outstanding, 0);
  assert.equal(calls, 1);
  assert.deepEqual(attempts, [1, 1, 1, 2]);
});

test('reverse results and follow-up requests keep the original local input', async (t) => {
  const { r } = setup(
    t,
    {
      bot: () => async (m, ctx) => {
        if (!m.outcome) {
          ctx.request('ask', { receiver: m.content === 'A' ? slow : fast, content: m.content });
        } else if (m.content === 'B') {
          ctx.request('again', { receiver: fast, content: 'next' });
        } else {
          return { type: 'reply', content: `${m.originalContent} ${m.content}` };
        }
        return { type: 'defer' };
      },
      worker: () => async (m) => {
        if (m.content === 'A') {
          throw new Error('hold');
        }
        return { type: 'reply', content: m.content };
      },
    },
    3,
  );
  const bot = r.spawn('b', 'bot');
  const slow = r.spawn('s', 'worker');
  const fast = r.spawn('f', 'worker');
  r.send('a', { receiver: bot, content: 'A' });
  r.send('b', { receiver: bot, content: 'B' });
  await until(() => r.request('b')?.status === 'completed');
  assert.equal(r.request('b')?.reply, 'B next');
  const [held] = r.listUnresolved();
  assert.ok(held);
  r.resolve(held.message.id, held.revision, 'discard');
  await until(() => r.request('a')?.status === 'completed');
  assert.equal(r.request('a')?.reply, 'A discarded');
  assert.equal(r.inspect(bot.id).outstanding, 0);
});

test('discarding a held result closes the input and releases later arrivals while stopped', async (t) => {
  const { r } = setup(
    t,
    {
      bot: () => async (m, ctx) => {
        if (m.outcome) {
          throw new Error('hold result');
        }
        ctx.request('1', { receiver: fast, content: 'first' });
        ctx.request('2', { receiver: slow, content: 'second' });
        return { type: 'defer' };
      },
      fast: () => async () => {},
      slow: () => async () => {
        throw new Error('hold work');
      },
    },
    2,
  );
  const bot = r.spawn('b', 'bot');
  const fast = r.spawn('f', 'fast');
  const slow = r.spawn('s', 'slow');
  r.send('a', { receiver: bot, content: 'start' });
  await until(() => r.listUnresolved().length === 2);
  await r.stop(bot.id);
  const result = r.listUnresolved().find((h) => h.message.outcome === 'silent');
  assert.ok(result);
  r.resolve(result.message.id, result.revision, 'discard');
  assert.equal(r.request('a')?.status, 'discarded');
  assert.equal(r.inspect(bot.id).outstanding, 1);
  const [work] = r.listUnresolved();
  assert.ok(work);
  r.resolve(work.message.id, work.revision, 'complete');
  assert.equal(r.inspect(bot.id).outstanding, 0);
  assert.equal(r.inspect(bot.id).pending, 0);
});

test('one result can defer for a queued sibling, excluding the result being consumed', async (t) => {
  const events: string[] = [];
  const { r } = setup(
    t,
    {
      bot: () => async (m, ctx) => {
        if (m.outcome) {
          events.push(m.content);
          if (events.length === 2) {
            return { type: 'reply', content: events.join(' ') };
          }
        } else {
          ctx.request('a', { receiver: worker, content: 'first' });
          ctx.request('b', { receiver: other, content: 'second' });
        }
        return { type: 'defer' };
      },
      worker: () => async (m) => ({ type: 'reply', content: m.content }),
    },
    2,
  );
  const bot = r.spawn('b', 'bot');
  const worker = r.spawn('w', 'worker');
  const other = r.spawn('o', 'worker');
  r.send('a', { receiver: bot, content: 'start' });
  await until(() => r.request('a')?.status === 'completed');
  assert.equal(r.request('a')?.reply, 'first second');
  assert.equal(r.inspect(bot.id).outstanding, 0);
});

test('nested branches keep independent replies and reservations across restart', async (t) => {
  const audits: string[] = [];
  const checks: string[] = [];
  const { r, start } = setup(
    t,
    {
      intake: () => async (m, ctx) => {
        if (m.outcome) {
          return { type: 'reply', content: `${m.originalContent} received ${m.content}` };
        }
        ctx.request('review', { receiver: coordinator, content: m.content });
        return { type: 'defer' };
      },
      coordinator: () => async (m, ctx) => {
        if (!m.outcome) {
          ctx.request('check', { receiver: shared, content: m.content });
          const receiver = m.content === 'A' ? first : second;
          ctx.request('audit', { receiver, content: m.content });
        } else if (m.sender?.id === shared.id) {
          checks.push(`${m.originalContent}:${m.content}`);
        } else {
          return { type: 'reply', content: `${m.originalContent} verified ${m.content}` };
        }
        return { type: 'defer' };
      },
      check: () => async (m) => {
        checks.push(m.content);
        return { type: 'reply', content: m.content };
      },
      audit: () => async (m, ctx) => {
        audits.push(`${m.content}:${ctx.attempt}`);
        if (ctx.attempt === 1) {
          throw new Error('Hold the audit');
        }
        return { type: 'reply', content: m.content };
      },
    },
    4,
  );
  const intake = r.spawn('intake', 'intake');
  const coordinator = r.spawn('coordinator', 'coordinator');
  const shared = r.spawn('shared', 'check');
  const first = r.spawn('first', 'audit');
  const second = r.spawn('second', 'audit');
  r.send('one', { receiver: intake, content: 'A' });
  r.send('two', { receiver: intake, content: 'B' });
  await until(() => r.listUnresolved().length === 2 && r.inspect(coordinator.id).outstanding === 2);
  assert.equal(r.inspect(intake.id).outstanding, 2);
  const later = r.listUnresolved().find((item) => item.message.receiver.id === second.id);
  assert.ok(later);
  r.resolve(later.message.id, later.revision, 'retry');
  await until(() => r.request('two')?.status === 'completed');
  assert.equal(r.request('two')?.reply, 'B received B verified B');
  assert.equal(r.request('one')?.status, 'deferred');
  await r.shutdown();

  const next = start();
  t.onTestFinished(() => next.shutdown());
  assert.equal(next.inspect(intake.id).outstanding, 1);
  assert.equal(next.inspect(coordinator.id).outstanding, 1);
  const [earlier] = next.listUnresolved();
  assert.ok(earlier);
  assert.equal(earlier.message.receiver.id, first.id);
  next.resolve(earlier.message.id, earlier.revision, 'retry');
  await until(() => next.request('one')?.status === 'completed');
  assert.equal(next.request('one')?.reply, 'A received A verified A');
  assert.equal(next.request('two')?.reply, 'B received B verified B');
  assert.deepEqual(checks.sort(), ['A', 'A:A', 'B', 'B:B']);
  assert.deepEqual(audits.sort(), ['A:1', 'A:2', 'B:1', 'B:2']);
  for (const actor of [intake, coordinator, shared, first, second]) {
    assert.equal(next.inspect(actor.id).occupancy, 0);
    assert.equal(next.inspect(actor.id).outstanding, 0);
  }
});

function interrupt(database: string, boundary: string) {
  const exit = spawnSync(process.execPath, ['test/actor/interrupt.ts', database, boundary], {
    timeout: 4000,
    encoding: 'utf8',
  });
  assert.ifError(exit.error);
  assert.equal(exit.signal, 'SIGKILL', exit.stderr);
  return exit.stdout;
}

test('repeated crashes after delegation preserve a single request and result', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aula-retry-'));
  const database = join(dir, 'runtime.db');
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const original = interrupt(database, 'retry');
  assert.equal(interrupt(database, 'retry'), original);
  assert.equal(interrupt(database, 'retry'), original);
  const { input, worker, receipt } = JSON.parse(original);
  const results: string[] = [];
  const runtime = createRuntime({
    database,
    behaviors: {
      bot: () => async (m, ctx) => {
        if (!m.outcome) {
          assert.deepEqual(ctx.request('work', { receiver: worker, content: 'work' }), receipt);
          return { type: 'defer' };
        }
        results.push(m.inReplyTo ?? '');
        return { type: 'reply', content: m.content };
      },
      worker: () => async (m) => {
        appendFileSync(`${database}.calls`, m.id);
        return { type: 'reply', content: 'answer' };
      },
    },
  });
  t.onTestFinished(() => runtime.shutdown());
  const [held] = runtime.listUnresolved();
  assert.ok(held);
  assert.equal(held.message.id, input);
  assert.equal(held.attempt, 3);
  const receiver = held.message.receiver;
  assert.equal(runtime.inspect(receiver.id).outstanding, 1);
  assert.throws(() => runtime.send('input', { receiver, content: 'other' }), /conflict/);
  runtime.resolve(input, held.revision, 'retry');
  await until(() => runtime.request('input')?.status === 'completed');
  assert.equal(runtime.request('input')?.reply, 'answer');
  assert.equal(readFileSync(`${database}.calls`, 'utf8'), receipt.id);
  assert.deepEqual(results, [receipt.id]);
  assert.equal(runtime.inspect(receiver.id).outstanding, 0);
  assert.equal(runtime.inspect(worker.id).occupancy, 0);
});

for (const BOUNDARY of ['processing', 'deferred', 'completed']) {
  test(`recover a collaboration interrupted at ${BOUNDARY} before notification`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'aula-interrupt-'));
    const database = join(dir, 'runtime.db');
    t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    interrupt(database, BOUNDARY);
    const calls: string[] = [];
    const behavior: BehaviorFactory = () => async (m) => {
      calls.push(m.content);
      return { type: 'reply', content: 'answer' };
    };
    const runtime = createRuntime({ database, behaviors: { bot: behavior, worker: behavior } });
    t.onTestFinished(() => runtime.shutdown());
    const input = runtime.request('input');
    assert.ok(input);
    assert.equal(input.status, BOUNDARY);
    const id = input.message.receiver.id;
    assert.equal(runtime.inspect(id).outstanding, Number(BOUNDARY !== 'completed'));
    if (BOUNDARY === 'processing') {
      const [held] = runtime.listUnresolved();
      assert.ok(held);
      await runtime.stop(id);
      runtime.resolve(held.message.id, held.revision, 'discard');
      await until(() => runtime.inspect(id).outstanding === 0);
      assert.equal(runtime.request('input')?.status, 'discarded');
      assert.deepEqual(calls, ['work']);
      return;
    }
    await until(() => runtime.request('input')?.status === 'completed');
    await tick();
    assert.equal(runtime.request('input')?.reply, 'answer');
    assert.deepEqual(calls, BOUNDARY === 'completed' ? [] : ['work', 'answer']);
    assert.equal(runtime.inspect(id).outstanding, 0);
  });
}
