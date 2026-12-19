import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { type TestContext, test } from 'vitest';
import { createRuntime } from '../../src/actor/runtime.ts';
import { openDatabase } from '../../src/actor/storage/database.ts';
import type { ActorContext, BehaviorFactory, Message } from '../../src/actor/types.ts';

function setup(t: TestContext, behaviors: Record<string, BehaviorFactory>, concurrency = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'aula-'));
  const database = join(dir, 'actors.db');
  const options = { database, behaviors, concurrency };
  const runtime = createRuntime(options);
  t.onTestFinished(async () => {
    await runtime.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { spawn: runtime.spawn, send: runtime.send, shutdown: runtime.shutdown, options };
}

test('creates behaviors lazily and gives each actor one turn per round', async (t) => {
  const calls: string[] = [];
  const finished = Promise.withResolvers<void>();
  let instances = 0;
  const runtime = setup(t, {
    record: (self) => {
      instances++;
      return async (message, context) => {
        assert.deepEqual(context.self, self);
        assert.equal(message.sender, null);
        assert.ok(Object.isFrozen(message) && Object.isFrozen(message.receiver));
        calls.push(message.content);
        if (calls.length === 3) {
          finished.resolve();
        }
      };
    },
  });
  const a = runtime.spawn('a', 'record');
  const b = runtime.spawn('b', 'record');
  runtime.send('1', { receiver: a, content: 'A1' });
  runtime.send('2', { receiver: a, content: 'A2' });
  runtime.send('3', { receiver: b, content: 'B1' });
  assert.equal(instances, 0);
  await finished.promise;
  await runtime.shutdown();
  assert.deepEqual(calls, ['A1', 'B1', 'A2']);
  assert.equal(instances, 2);
  const db = openDatabase(runtime.options.database);
  try {
    const row = db
      .prepare(`SELECT count(*) AS n FROM deliveries
      WHERE status = 'completed' AND attempt = 1 AND revision = 2`)
      .get();
    assert.equal(row?.n, 3);
  } finally {
    db.close();
  }
});

test('bounds overlap and wakes a busy actor once after new arrivals', async (t) => {
  const started: string[] = [];
  const gate = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const runtime = setup(
    t,
    {
      wait:
        () =>
        async ({ content }) => {
          started.push(content);
          if (started.length === 4) {
            finished.resolve();
          }
          await gate.promise;
        },
    },
    2,
  );
  const a = runtime.spawn('a', 'wait');
  for (const id of ['a', 'b', 'c']) {
    runtime.send(id, { receiver: runtime.spawn(id, 'wait'), content: id });
  }
  await nextTurn();
  const second = { receiver: a, content: 'second' };
  runtime.send('again', second);
  runtime.send('again', second);
  await nextTurn();
  gate.resolve();
  assert.deepEqual(started, ['a', 'b']);
  await finished.promise;
  await runtime.shutdown();
  assert.deepEqual(started, ['a', 'b', 'c', 'second']);
});

test('context operations commit immediately, share input scope and expire after return', async (t) => {
  const received = Promise.withResolvers<Message>();
  const calls: string[] = [];
  let saved: ActorContext | undefined;
  const runtime = setup(
    t,
    {
      parent: () => async (message, context) => {
        saved = context;
        const receiver = context.spawn('job', 'child');
        assert.deepEqual(receiver, context.spawn('job', 'child'));
        const output = { receiver, content: 'work', inReplyTo: message.id };
        assert.deepEqual(context.send('job', output), context.send('job', output));
        calls.push('sent');
      },
      child: () => async (message) => {
        calls.push('received');
        received.resolve(message);
      },
    },
    2,
  );
  const receiver = runtime.spawn('job', 'parent');
  const input = runtime.send('job', { receiver, content: 'start' });
  const result = await received.promise;
  assert.deepEqual(calls, ['sent', 'received']);
  assert.deepEqual(result.sender, receiver);
  assert.ok(Object.isFrozen(result.sender));
  assert.equal(result.causationId, input.id);
  assert.equal(result.inReplyTo, input.id);
  assert.equal(result.content, 'work');
  assert.throws(() => saved?.spawn('late', 'child'), /expired/);
  assert.throws(() => saved?.send('late', result), /expired/);
});

test('factory and handler errors isolate their mailboxes across restart', async (t) => {
  const calls: string[] = [];
  const done = Promise.withResolvers<void>();
  const runtime = setup(t, {
    broken: () => {
      throw new Error('factory');
    },
    bad:
      () =>
      async ({ content }) => {
        calls.push(content);
        throw new Error('handler');
      },
    good: () => async () => {
      done.resolve();
    },
  });
  for (const key of ['broken', 'bad', 'good']) {
    const receiver = runtime.spawn(key, key);
    runtime.send(key, { receiver, content: key });
    if (key === 'bad') {
      runtime.send('later', { receiver, content: 'later' });
    }
  }
  await done.promise;
  await runtime.shutdown();
  const reopened = createRuntime(runtime.options);
  await nextTurn();
  await reopened.shutdown();
  assert.deepEqual(calls, ['bad']);
  const db = openDatabase(runtime.options.database);
  try {
    assert.equal(
      db.prepare("SELECT status FROM actors WHERE behavior_key='broken'").get()?.status,
      'failed',
    );
    const states = db.prepare('SELECT status FROM deliveries ORDER BY rowid').all();
    assert.deepEqual(
      states.map((row) => row.status),
      ['pending', 'processing', 'pending', 'completed'],
    );
  } finally {
    db.close();
  }
});

test('shutdown before dispatch leaves pending work for reopening', async (t) => {
  const received = Promise.withResolvers<string>();
  const runtime = setup(t, {
    read:
      () =>
      async ({ content }) => {
        received.resolve(content);
      },
  });
  const receiver = runtime.spawn('a', 'read');
  runtime.send('input', { receiver, content: 'pending' });
  await runtime.shutdown();
  assert.throws(() => runtime.spawn('b', 'read'), /closed/);
  const reopened = createRuntime(runtime.options);
  assert.equal(await received.promise, 'pending');
  await reopened.shutdown();
});

test('an arrival between acknowledgment and slot release cannot lose its wakeup', async (t) => {
  const seen: string[] = [];
  const runtime = setup(t, {
    record:
      () =>
      async ({ receiver: self, content }) => {
        seen.push(content);
        if (content === 'first') {
          const sendAgain = () => runtime.send('second', { receiver: self, content: 'second' });
          // Let the handler and context cleanup settle before the dispatcher releases its slot.
          queueMicrotask(() => queueMicrotask(() => queueMicrotask(sendAgain)));
        }
      },
  });
  const receiver = runtime.spawn('actor', 'record');
  runtime.send('first', { receiver, content: 'first' });
  await nextTurn();
  await nextTurn();
  assert.deepEqual(seen, ['first', 'second']);
});

test('invalid runtime limits do not leak the database lock', async (t) => {
  const runtime = setup(t, {});
  await runtime.shutdown();
  const options = runtime.options;
  assert.throws(() => createRuntime({ ...options, concurrency: 0 }), RangeError);
  assert.throws(() => createRuntime({ ...options, mailboxCapacity: -1 }), RangeError);
  await createRuntime(options).shutdown();
});

test('a missing factory on restart fails the actor before claiming', async (t) => {
  const runtime = setup(t, { removed: () => async () => {} });
  const receiver = runtime.spawn('a', 'removed');
  runtime.send('a', { receiver, content: 'waiting' });
  await runtime.shutdown();
  const reopened = createRuntime({ ...runtime.options, behaviors: {} });
  await nextTurn();
  assert.throws(() => reopened.send('b', { receiver, content: 'more' }), /disabled/);
  await reopened.shutdown();
});

test('an acknowledgment failure stops dispatch without retrying the handler', async (t) => {
  const seen: string[] = [];
  const runtime = setup(t, {
    record:
      () =>
      async ({ content }) => {
        seen.push(content);
      },
  });
  const receiver = runtime.spawn('a', 'record');
  runtime.send('one', { receiver, content: 'first' });
  runtime.send('two', { receiver, content: 'second' });
  await runtime.shutdown();
  const db = openDatabase(runtime.options.database);
  db.exec(`CREATE TRIGGER refuse_ack BEFORE UPDATE ON deliveries
    WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'failure'); END`);
  db.close();
  const reopened = createRuntime(runtime.options);
  await nextTurn();
  assert.throws(() => reopened.spawn('another', 'record'), /closed/);
  await reopened.shutdown();
  assert.deepEqual(seen, ['first']);
});

test('scheduling uses the receiver snapshot that was committed', async (t) => {
  const seen: string[] = [];
  const runtime = setup(t, {
    record:
      () =>
      async ({ receiver }) => {
        seen.push(receiver.id);
      },
  });
  const first = runtime.spawn('first', 'record');
  const other = runtime.spawn('other', 'record');
  let reads = 0;
  runtime.send('input', {
    get receiver() {
      return reads++ === 0 ? first : other;
    },
    content: 'hello',
  });
  await nextTurn();
  assert.deepEqual(seen, [first.id]);
});

test('draining replays committed requests but only active turns can add work', async (t) => {
  const gate = Promise.withResolvers<void>();
  const runtime = setup(t, {
    wait: () => async (_, context) => {
      await gate.promise;
      context.send('internal', { receiver: context.self, content: 'later' });
    },
  });
  const receiver = runtime.spawn('a', 'wait');
  const input = { receiver, content: 'first' };
  const receipt = runtime.send('one', input);
  await nextTurn();
  const stopping = runtime.shutdown();
  try {
    assert.deepEqual(runtime.spawn('a', 'wait'), receiver);
    assert.deepEqual(runtime.send('one', input), receipt);
    assert.throws(() => runtime.send('one', { ...input, content: 'changed' }), /conflict/);
    assert.throws(() => runtime.spawn('b', 'wait'), /closed/);
    assert.throws(() => runtime.send('two', input), /closed/);
  } finally {
    gate.resolve();
    await stopping;
  }
  assert.throws(() => runtime.send('one', input), /closed/);
  const db = openDatabase(runtime.options.database);
  try {
    const rows = db.prepare('SELECT status FROM deliveries ORDER BY sequence').all();
    assert.deepEqual(
      rows.map((row) => row.status),
      ['completed', 'pending'],
    );
  } finally {
    db.close();
  }
});

test('a fatal write failure blocks other live contexts and acknowledgments', async (t) => {
  const gate = Promise.withResolvers<void>();
  const blocked: string[] = [];
  const runtime = setup(
    t,
    {
      work: () => async (message, context) => {
        if (message.content === 'wait') {
          await gate.promise;
          try {
            context.send('late', { receiver: context.self, content: 'late' });
          } catch {
            blocked.push('send');
          }
          try {
            context.spawn('late', 'work');
          } catch {
            blocked.push('spawn');
          }
        }
      },
    },
    2,
  );
  const first = runtime.spawn('a', 'work');
  const second = runtime.spawn('b', 'work');
  runtime.send('first', { receiver: first, content: 'fail' });
  runtime.send('second', { receiver: second, content: 'wait' });
  await runtime.shutdown();
  const db = openDatabase(runtime.options.database);
  db.exec(`CREATE TRIGGER refuse_first BEFORE UPDATE ON deliveries
    WHEN NEW.status='completed' AND NEW.actor_id='${first.id}'
    BEGIN SELECT RAISE(ABORT, 'failure'); END`);
  db.close();
  const reopened = createRuntime(runtime.options);
  await nextTurn();
  gate.resolve();
  await reopened.shutdown();
  assert.deepEqual(blocked, ['send', 'spawn']);
  const check = openDatabase(runtime.options.database);
  try {
    const rows = check.prepare('SELECT status FROM deliveries').all();
    assert.deepEqual(
      rows.map((row) => row.status),
      ['processing', 'processing'],
    );
    assert.equal(check.prepare('SELECT count(*) AS n FROM actors').get()?.n, 2);
  } finally {
    check.close();
  }
});

test('catching a failed context write cannot turn the input into a success', async (t) => {
  const runtime = setup(t, {
    record: () => async (_, context) => {
      try {
        context.send('reply', { receiver: context.self, content: 'reply' });
      } catch {
        return;
      }
    },
  });
  const receiver = runtime.spawn('a', 'record');
  runtime.send('input', { receiver, content: 'first' });
  await runtime.shutdown();
  const db = openDatabase(runtime.options.database);
  db.exec(`CREATE TRIGGER refuse_outgoing BEFORE INSERT ON messages
    BEGIN SELECT RAISE(ABORT, 'failure'); END`);
  db.close();
  const reopened = createRuntime(runtime.options);
  await nextTurn();
  await reopened.shutdown();
  const check = openDatabase(runtime.options.database);
  try {
    assert.equal(check.prepare('SELECT status FROM deliveries').get()?.status, 'processing');
  } finally {
    check.close();
  }
});

test('shutdown during factory initialization prevents a new claim', async (t) => {
  const seen: string[] = [];
  const runtime = setup(t, {
    record: () => {
      runtime.shutdown().catch(assert.fail);
      return async ({ content }) => {
        seen.push(content);
      };
    },
  });
  const receiver = runtime.spawn('actor', 'record');
  runtime.send('input', { receiver, content: 'waiting' });
  await nextTurn();
  await runtime.shutdown();
  assert.equal(seen.length, 0);
  const db = openDatabase(runtime.options.database);
  try {
    const row = db.prepare('SELECT status, attempt FROM deliveries').get();
    assert.equal(row?.status, 'pending');
    assert.equal(row?.attempt, 0);
  } finally {
    db.close();
  }

  const reopened = createRuntime({
    ...runtime.options,
    behaviors: {
      record:
        () =>
        async ({ content }) => {
          seen.push(content);
        },
    },
  });
  await nextTurn();
  await reopened.shutdown();
  assert.deepEqual(seen, ['waiting']);
});

test('borrowed storage defers all turns until activation and survives shutdown', async (t) => {
  let calls = 0;
  const first = setup(t, {
    count: () => async () => {
      calls++;
    },
  });
  const receiver = first.spawn('a', 'count');
  first.send('old', { receiver, content: 'initial' });
  await first.shutdown();
  const database = openDatabase(first.options.database);
  t.onTestFinished(() => database.close());
  const options = { ...first.options, database, deferDispatch: true };
  const failed = createRuntime(options);
  await nextTurn();
  await failed.shutdown();
  assert.equal(calls, 0);
  assert.ok(database.isOpen);
  assert.throws(() => failed.inspect());
  const runtime = createRuntime(options);
  runtime.send('new', { receiver, content: 'next' });
  await nextTurn();
  assert.equal(calls, 0);
  runtime.activate();
  await nextTurn();
  await nextTurn();
  await runtime.shutdown();
  assert.equal(calls, 2);
  assert.ok(database.isOpen);
});

test('fatal completion errors notify the host without closing its connection', async (t) => {
  const first = setup(t, { job: () => async () => {} });
  await first.shutdown();
  const db = openDatabase(first.options.database);
  t.onTestFinished(() => db.close());
  assert.throws(() => createRuntime({ ...first.options, database: db, mailboxCapacity: 0 }));
  assert.ok(db.isOpen);
  const failed = Promise.withResolvers<void>();
  const runtime = createRuntime({
    ...first.options,
    database: db,
    onStorageFailure: failed.resolve,
  });
  db.exec(
    "CREATE TRIGGER fault BEFORE UPDATE ON deliveries WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT, 'failure'); END",
  );
  runtime.send('test', { receiver: runtime.spawn('a', 'job'), content: 'go' });
  await failed.promise;
  await runtime.shutdown();
  assert.equal(db.prepare('SELECT status FROM deliveries').get()?.status, 'processing');
});
