import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { type TestContext, test } from 'vitest';
import { createRuntime } from '../../src/actor/runtime.ts';
import type { BehaviorFactory } from '../../src/actor/types.ts';

function setup(t: TestContext, behaviors: Record<string, BehaviorFactory>, mailboxCapacity = 4) {
  const dir = mkdtempSync(join(tmpdir(), 'aula-recovery-'));
  const options = { database: join(dir, 'actors.db'), behaviors, mailboxCapacity };
  const runtime = createRuntime(options);
  t.onTestFinished(async () => {
    await runtime.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { runtime, options };
}

test('inspection includes stopped and failed actors and held input operations', async (t) => {
  const { runtime, options } = setup(t, {
    broken: () => {
      throw new Error('factory');
    },
    parent: () => async (_, ctx) => {
      const receiver = ctx.spawn('child', 'broken');
      ctx.send('progress', { receiver, content: 'work' });
      throw new Error('private details');
    },
  });
  const receiver = runtime.spawn('a', 'parent');
  const input = runtime.send('input', { receiver, content: 'one' });
  runtime.send('later', { receiver, content: 'two' });
  await tick();
  await tick();
  await runtime.stop(receiver.id);
  await runtime.shutdown();
  const r = createRuntime(options);
  try {
    assert.deepEqual(
      r
        .inspect()
        .map((a) => a.status)
        .sort(),
      ['failed', 'stopped'],
    );
    const info = r.inspect(receiver.id);
    assert.equal(info.pending, 1);
    assert.equal(info.occupancy, 2);
    assert.equal(info.limit, 4);
    assert.equal(info.head?.id, input.id);
    const [held] = r.listUnresolved();
    assert.ok(held);
    assert.equal(held.message.content, 'one');
    assert.equal(held.reason, 'handler_failure');
    assert.equal(held.attempt, 1);
    assert.deepEqual(
      held.operations.map((op) => op.kind),
      ['spawn', 'send'],
    );
    r.resolve(input.id, held.revision, 'complete');
    assert.equal(r.inspect(receiver.id).occupancy, 1);
    assert.deepEqual(r.listUnresolved(), []);
    assert.throws(() => r.inspect('missing'), /Unknown/);
  } finally {
    await r.shutdown();
  }
});

test('rejects decisions on live turns and stale revisions, retry reuses operation identities', async (t) => {
  const gate = Promise.withResolvers<void>();
  const ids: string[] = [];
  let instances = 0;
  const { runtime } = setup(t, {
    task: () => {
      const instance = ++instances;
      return async (_, ctx) => {
        ids.push(ctx.spawn('child', 'task').id);
        await gate.promise;
        if (instance === 1) {
          throw new Error('first');
        }
      };
    },
  });
  const receiver = runtime.spawn('parent', 'task');
  const input = runtime.send('first', { receiver, content: 'run' });
  await tick();
  try {
    assert.equal(runtime.listUnresolved().length, 0);
    assert.throws(() => runtime.resolve(input.id, 1, 'retry'), /active/);
  } finally {
    gate.resolve();
  }
  await tick();
  const [held] = runtime.listUnresolved();
  assert.ok(held);
  assert.throws(() => runtime.resolve(input.id, held.revision, 'reapply'), /decision/);
  runtime.resolve(input.id, held.revision, 'retry');
  assert.throws(() => runtime.resolve(input.id, held.revision, 'retry'), /stale/i);
  await tick();
  assert.equal(instances, 2);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.equal(runtime.inspect(receiver.id).occupancy, 0);
});

test('two full mailboxes require explicit discard and reapply with the latest revision', async (t) => {
  const seen: string[] = [];
  const { runtime } = setup(
    t,
    {
      link:
        () =>
        async ({ content }) => {
          seen.push(content);
          if (content === 'done') {
            return;
          }
          return { receiver: { id: content }, content: 'done' };
        },
    },
    1,
  );
  const a = runtime.spawn('a', 'link');
  const b = runtime.spawn('b', 'link');
  const first = runtime.send('1', { receiver: a, content: b.id });
  const second = runtime.send('2', { receiver: b, content: a.id });
  await tick();
  await tick();
  const held = runtime.listUnresolved();
  assert.equal(held.length, 2);
  const left = held.find((item) => item.message.id === first.id);
  const right = held.find((item) => item.message.id === second.id);
  assert.ok(left && right);
  assert.equal(left.reason, 'full');
  assert.equal(left.output?.receiver.id, b.id);
  assert.throws(() => runtime.resolve(second.id, right.revision, 'retry'), /decision/);
  runtime.resolve(second.id, right.revision, 'reapply');
  runtime.resolve(first.id, left.revision, 'discard');
  await tick();
  const [remaining] = runtime.listUnresolved();
  assert.ok(remaining);
  assert.equal(remaining.revision, right.revision + 1);
  assert.throws(() => runtime.resolve(second.id, right.revision, 'discard'), /stale/i);
  runtime.resolve(second.id, remaining.revision, 'reapply');
  assert.equal(runtime.inspect(a.id).head?.id, right.output?.id);
  await tick();
  assert.deepEqual(seen, [b.id, a.id, 'done']);
  assert.equal(runtime.listUnresolved().length, 0);
});

test('discard drops private memory and wakes the next pending delivery', async (t) => {
  let instances = 0;
  const seen: number[] = [];
  const { runtime } = setup(t, {
    work: () => {
      const instance = ++instances;
      return async ({ content }) => {
        seen.push(instance);
        if (content === 'first') {
          return { receiver: { id: 'missing' }, content: 'output' };
        }
        return;
      };
    },
  });
  const receiver = runtime.spawn('a', 'work');
  const input = runtime.send('1', { receiver, content: 'first' });
  runtime.send('2', { receiver, content: 'next' });
  await tick();
  const [held] = runtime.listUnresolved();
  assert.ok(held);
  assert.throws(() => runtime.resolve(input.id, held.revision + 1, 'discard'), /stale/i);
  runtime.resolve(input.id, held.revision, 'discard');
  await tick();
  assert.deepEqual(seen, [1, 2]);
});

test('reapply preserves the source instance and wakes both mailboxes', async (t) => {
  let instances = 0;
  const received: string[] = [];
  const { runtime } = setup(t, {
    parent: () => {
      const instance = ++instances;
      return async ({ content }) => {
        received.push(content + instance);
        if (content === 'request') {
          return { receiver: target, content: 'reply' };
        }
        return;
      };
    },
    child:
      () =>
      async ({ content }) => {
        received.push(content);
      },
  });
  const target = runtime.spawn('b', 'child');
  await runtime.stop(target.id);
  const receiver = runtime.spawn('a', 'parent');
  runtime.send('one', { receiver, content: 'request' });
  runtime.send('two', { receiver, content: 'later' });
  await tick();
  const [held] = runtime.listUnresolved();
  assert.ok(held);
  assert.equal(held.reason, 'disabled');
  runtime.start(target.id);
  runtime.resolve(held.message.id, held.revision, 'reapply');
  await tick();
  await tick();
  assert.deepEqual(received.sort(), ['later1', 'reply', 'request1']);
  assert.equal(instances, 1);
  const closing = runtime.shutdown();
  assert.throws(() => runtime.resolve(held.message.id, held.revision, 'discard'), /closed/);
  await closing;
});
