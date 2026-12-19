import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { type TestContext, test, vi } from 'vitest';
import { createRuntime } from '../../src/actor/runtime.ts';
import { openDatabase } from '../../src/actor/storage/database.ts';
import type { BehaviorFactory } from '../../src/actor/types.ts';

function setup(
  t: TestContext,
  behaviors: Record<string, BehaviorFactory>,
  handlerTimeoutMs?: number,
) {
  const dir = mkdtempSync(join(tmpdir(), 'aula-lifecycle-'));
  const database = join(dir, 'actors.db');
  const options = {
    database,
    behaviors,
    ...(handlerTimeoutMs === undefined ? {} : { handlerTimeoutMs }),
  };
  const runtime = createRuntime(options);
  t.onTestFinished(async () => {
    await runtime.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { runtime, options };
}

test('stop waits for the active turn and start rebuilds the behavior lazily', async (t) => {
  const gate = Promise.withResolvers<void>();
  const calls: string[] = [];
  let instances = 0;
  const { runtime } = setup(t, {
    work: () => {
      const instance = ++instances;
      return async ({ content }, { signal }) => {
        calls.push(`${instance}:${content}`);
        if (content === 'first') {
          await gate.promise;
          calls.push(signal.aborted ? 'aborted' : 'finished');
        }
      };
    },
  });
  const receiver = runtime.spawn('actor', 'work');
  const input = { receiver, content: 'first' };
  const receipt = runtime.send('one', input);
  runtime.send('two', { receiver, content: 'second' });
  await nextTurn();
  const stop = runtime.stop(receiver.id).then(() => {
    calls.push('stopped');
  });
  try {
    assert.throws(() => runtime.start(receiver.id), /active/);
    assert.throws(() => runtime.send('three', input), /disabled/);
    assert.deepEqual(runtime.send('one', input), receipt);
    await nextTurn();
    assert.deepEqual(calls, ['1:first']);
  } finally {
    gate.resolve();
    await stop;
  }
  await nextTurn();
  assert.deepEqual(calls, ['1:first', 'finished', 'stopped']);
  runtime.start(receiver.id);
  assert.equal(instances, 1);
  await nextTurn();
  runtime.start(receiver.id);
  runtime.send('three', { receiver, content: 'third' });
  await nextTurn();
  assert.deepEqual(calls, ['1:first', 'finished', 'stopped', '2:second', '2:third']);
});

test('stop before dispatch persists across shutdown and requires a factory to start', async (t) => {
  const calls: string[] = [];
  const { runtime, options } = setup(t, {
    work:
      () =>
      async ({ content }) => {
        calls.push(content);
      },
  });
  const receiver = runtime.spawn('actor', 'work');
  runtime.send('one', { receiver, content: 'pending' });
  await runtime.stop(receiver.id);
  await runtime.stop(receiver.id);
  await runtime.shutdown();
  const missing = createRuntime({ ...options, behaviors: {} });
  assert.throws(() => missing.start(receiver.id), /factory/);
  await missing.shutdown();
  const reopened = createRuntime(options);
  await nextTurn();
  assert.equal(calls.length, 0);
  reopened.start(receiver.id);
  await nextTurn();
  await reopened.shutdown();
  assert.deepEqual(calls, ['pending']);
});

test('start retries a failed factory but never replays a held handler input', async (t) => {
  let attempts = 0;
  const seen: string[] = [];
  const { runtime } = setup(t, {
    work: () => {
      if (++attempts === 1) {
        throw new Error('factory');
      }
      return async ({ content }) => {
        seen.push(content);
        throw new Error('handler');
      };
    },
  });
  const receiver = runtime.spawn('a', 'work');
  runtime.send('one', { receiver, content: 'one' });
  runtime.send('two', { receiver, content: 'two' });
  await nextTurn();
  await nextTurn();
  assert.equal(attempts, 1);
  runtime.start(receiver.id);
  await nextTurn();
  await runtime.stop(receiver.id);
  runtime.start(receiver.id);
  await nextTurn();
  assert.deepEqual(seen, ['one']);
  assert.equal(attempts, 2);
});

test('a deadline requests cancellation while a late final send can still commit', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  const gate = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  const seen: string[] = [];
  const { runtime } = setup(
    t,
    {
      slow: () => async (_, context) => {
        signal = context.signal;
        await gate.promise;
        return { receiver: target, content: 'late' };
      },
      target:
        () =>
        async ({ content }) => {
          seen.push(content);
        },
    },
    50,
  );
  const target = runtime.spawn('b', 'target');
  const source = runtime.spawn('a', 'slow');
  runtime.send('input', { receiver: source, content: 'go' });
  await nextTurn();
  const stopping = runtime.stop(source.id);
  try {
    vi.advanceTimersByTime(49);
    assert.equal(signal?.aborted, false);
    vi.advanceTimersByTime(1);
    assert.equal(signal?.aborted, true);
    assert.throws(() => runtime.start(source.id), /active/);
  } finally {
    gate.resolve();
    await stopping;
  }
  await nextTurn();
  assert.deepEqual(seen, ['late']);
});

test('throw on deadline leaves the input held and clears timers after normal returns', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  let completed: AbortSignal | undefined;
  const { runtime, options } = setup(
    t,
    {
      fast:
        () =>
        async (_, { signal }) => {
          completed = signal;
        },
      slow:
        () =>
        async (_, { signal }) => {
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          signal.throwIfAborted();
        },
    },
    10,
  );
  runtime.send('fast', { receiver: runtime.spawn('a', 'fast'), content: 'a' });
  runtime.send('slow', { receiver: runtime.spawn('b', 'slow'), content: 'b' });
  await nextTurn();
  await nextTurn();
  const closing = runtime.shutdown();
  vi.advanceTimersByTime(10);
  await closing;
  assert.equal(completed?.aborted, false);
  const db = openDatabase(options.database);
  try {
    const rows = db.prepare('SELECT status FROM deliveries ORDER BY rowid').all();
    assert.deepEqual(
      rows.map((row) => row.status),
      ['completed', 'processing'],
    );
  } finally {
    db.close();
  }
});

test('lifecycle commands reject unknown actors and cannot race shutdown', async (t) => {
  const { runtime, options } = setup(t, { work: () => async () => {} });
  const { id } = runtime.spawn('a', 'work');
  await assert.rejects(runtime.stop('missing'), /Unknown/);
  assert.throws(() => runtime.start('missing'), /Unknown/);
  const closing = runtime.shutdown();
  assert.throws(() => runtime.start(id), /closed/);
  await assert.rejects(runtime.stop(id), /closed/);
  await closing;
  for (const handlerTimeoutMs of [0, -1, 1.5, 2147483648, Number.NaN]) {
    assert.throws(() => createRuntime({ ...options, handlerTimeoutMs }), RangeError);
  }
});

test('stopping from the factory prevents a claim and releases the instance', async (t) => {
  let created = 0;
  const handled: number[] = [];
  let stopped: Promise<void> | undefined;
  const { runtime } = setup(t, {
    factory: (self) => {
      const instance = ++created;
      if (instance === 1) {
        stopped = runtime.stop(self.id);
      }
      return async () => {
        handled.push(instance);
      };
    },
  });
  const receiver = runtime.spawn('a', 'factory');
  runtime.send('input', { receiver, content: 'pending' });
  await nextTurn();
  await stopped;
  assert.equal(handled.length, 0);
  runtime.start(receiver.id);
  await nextTurn();
  assert.deepEqual(handled, [2]);
});

test('stop waits only for its actor while shutdown waits for every active turn', async (t) => {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const events: string[] = [];
  const { runtime, options } = setup(t, {
    work:
      () =>
      async ({ content }, { signal }) => {
        await (content === 'first' ? first.promise : second.promise);
        events.push(signal.aborted ? 'aborted' : content);
      },
  });
  await runtime.shutdown();
  const pair = createRuntime({ ...options, concurrency: 2 });
  const receiver = pair.spawn('a', 'work');
  pair.send('one', { receiver, content: 'first' });
  pair.send('two', { receiver: pair.spawn('b', 'work'), content: 'second' });
  await nextTurn();
  const stopping = pair.stop(receiver.id).then(() => {
    events.push('stopped');
  });
  const closing = pair.shutdown().then(() => {
    events.push('closed');
  });
  first.resolve();
  try {
    await nextTurn();
    assert.deepEqual(events, ['first', 'stopped']);
  } finally {
    second.resolve();
    await Promise.all([stopping, closing]);
  }
  assert.deepEqual(events, ['first', 'stopped', 'second', 'closed']);
});
