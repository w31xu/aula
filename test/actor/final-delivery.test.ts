import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { type TestContext, test } from 'vitest';
import { createRuntime } from '../../src/actor/runtime.ts';
import { openDatabase } from '../../src/actor/storage/database.ts';
import type { BehaviorFactory, Message } from '../../src/actor/types.ts';

function setup(t: TestContext, behaviors: Record<string, BehaviorFactory>, mailboxCapacity = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'aula-final-'));
  const database = join(dir, 'actors.db');
  const options = { database, behaviors, mailboxCapacity };
  const runtime = createRuntime(options);
  t.onTestFinished(async () => {
    await runtime.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { runtime, options };
}

test('final send follows progress and has a distinct receipt and causal identity', async (t) => {
  const seen: Message[] = [];
  const { runtime, options } = setup(t, {
    source: () => async (input, context) => {
      const receiver = context.spawn('child', 'record');
      context.send('final', { receiver, content: 'progress' });
      return { receiver, content: 'done', inReplyTo: input.id };
    },
    record: () => async (message) => {
      seen.push(message);
    },
  });
  const receiver = runtime.spawn('actor', 'source');
  const receipt = runtime.send('input', { receiver, content: 'go' });
  await nextTurn();
  await nextTurn();
  await nextTurn();
  await runtime.shutdown();
  assert.deepEqual(
    seen.map((item) => item.content),
    ['progress', 'done'],
  );
  const final = seen[1];
  assert.ok(final);
  assert.deepEqual(final.sender, receiver);
  assert.equal(final.causationId, receipt.id);
  assert.equal(final.inReplyTo, receipt.id);
  const db = openDatabase(options.database);
  try {
    const op = db
      .prepare('SELECT result FROM operations WHERE identity = ?')
      .get(JSON.stringify(['final', receipt.id]));
    assert.deepEqual(JSON.parse(String(op?.result)), { id: final.id, sequence: 2 });
    const row = db
      .prepare('SELECT status, revision FROM deliveries WHERE message_id = ?')
      .get(receipt.id);
    assert.equal(row?.status, 'completed');
    assert.equal(row?.revision, 3);
  } finally {
    db.close();
  }
});

test('only the final self-send can reuse the slot of the departing delivery', async (t) => {
  const seen: string[] = [];
  const { runtime } = setup(
    t,
    {
      loop:
        () =>
        async ({ content, receiver: self }, context) => {
          seen.push(content);
          if (content === 'first') {
            const next = { receiver: self, content: 'second' };
            assert.throws(() => context.send('early', next), /full/);
            return next;
          }
          return;
        },
    },
    1,
  );
  const receiver = runtime.spawn('a', 'loop');
  runtime.send('one', { receiver, content: 'first' });
  await nextTurn();
  await nextTurn();
  await runtime.shutdown();
  assert.deepEqual(seen, ['first', 'second']);
});

test('a full receiver holds the prepared source even after space returns and restart', async (t) => {
  const seen: string[] = [];
  const { runtime, options } = setup(t, {
    source:
      () =>
      async ({ content }) => {
        seen.push(content);
        return { receiver: target, content: 'blocked' };
      },
    target:
      () =>
      async ({ content }) => {
        seen.push(content);
      },
  });
  const target = runtime.spawn('b', 'target');
  const receiver = runtime.spawn('a', 'source');
  const input = runtime.send('one', { receiver, content: 'first' });
  runtime.send('two', { receiver, content: 'later' });
  runtime.send('three', { receiver: target, content: 'B1' });
  runtime.send('four', { receiver: target, content: 'B2' });
  await nextTurn();
  await nextTurn();
  await nextTurn();
  await runtime.shutdown();
  const reopened = createRuntime(options);
  await nextTurn();
  await reopened.shutdown();
  assert.deepEqual(seen, ['first', 'B1', 'B2']);
  const db = openDatabase(options.database);
  try {
    const row = db.prepare('SELECT * FROM deliveries WHERE message_id=?').get(input.id);
    assert.equal(row?.status, 'prepared');
    assert.equal(row?.rejection_reason, 'full');
    assert.equal(JSON.parse(String(row?.prepared_output)).receiver, target.id);
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get()?.n, 4);
    assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get()?.n, 6);
  } finally {
    db.close();
  }
});

test('failed source ACK rolls back all send records and restart applies the saved ID once', async (t) => {
  const seen: Message[] = [];
  const { runtime, options } = setup(t, {
    source: () => async (message) => {
      seen.push(message);
      return { receiver: target, content: 'result' };
    },
    target: () => async (message) => {
      seen.push(message);
    },
  });
  const target = runtime.spawn('b', 'target');
  const receiver = runtime.spawn('a', 'source');
  const input = runtime.send('input', { receiver, content: 'first' });
  await runtime.shutdown();
  const seed = openDatabase(options.database);
  seed.exec(`CREATE TRIGGER fail_apply BEFORE UPDATE ON deliveries
    WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT, 'fail'); END`);
  seed.close();
  const failing = createRuntime(options);
  await nextTurn();
  await failing.shutdown();

  const db = openDatabase(options.database);
  const row = db.prepare('SELECT * FROM deliveries WHERE message_id=?').get(input.id);
  const saved = JSON.parse(String(row?.prepared_output));
  try {
    assert.equal(row?.status, 'prepared');
    assert.equal(row?.revision, 2);
    assert.equal(row?.rejection_reason, null);
    assert.equal(db.prepare('SELECT count(*) AS n FROM deliveries').get()?.n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get()?.n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get()?.n, 3);
    db.exec(
      "DROP TRIGGER fail_apply; UPDATE actors SET status='stopped' WHERE behavior_key='source'",
    );
  } finally {
    db.close();
  }
  for (let i = 0; i < 2; i++) {
    const reopened = createRuntime(options);
    await nextTurn();
    await reopened.shutdown();
  }
  assert.deepEqual(
    seen.map((item) => item.content),
    ['first', 'result'],
  );
  assert.equal(seen[1]?.id, saved.id);
  assert.deepEqual(seen[1]?.sender, receiver);
});

test('invalid output remains processing and does not block unrelated actors', async (t) => {
  const seen: string[] = [];
  const { runtime, options } = setup(t, {
    invalid:
      () =>
      async ({ receiver }) => ({ receiver, content: ' ' }),
    good:
      () =>
      async ({ content }) => {
        seen.push(content);
      },
  });
  runtime.send('first', { receiver: runtime.spawn('a', 'invalid'), content: 'first' });
  runtime.send('second', { receiver: runtime.spawn('b', 'good'), content: 'second' });
  await nextTurn();
  await nextTurn();
  await runtime.shutdown();
  assert.deepEqual(seen, ['second']);
  const db = openDatabase(options.database);
  try {
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM deliveries WHERE status='processing'").get()?.n,
      1,
    );
  } finally {
    db.close();
  }
});

test('unknown and stopped targets retain the output without creating a receipt', async (t) => {
  const { runtime, options } = setup(t, {
    forward:
      () =>
      async ({ content }) => ({ receiver: { id: content }, content: 'result' }),
  });
  const stopped = runtime.spawn('target', 'forward');
  const sources = ['missing', stopped.id].map((content) => {
    const receiver = runtime.spawn(content, 'forward');
    return runtime.send(content, { receiver, content });
  });
  await runtime.shutdown();
  const db = openDatabase(options.database);
  db.prepare("UPDATE actors SET status='stopped' WHERE id=?").run(stopped.id);
  db.close();
  const reopened = createRuntime(options);
  await nextTurn();
  await nextTurn();
  await reopened.shutdown();
  const check = openDatabase(options.database);
  try {
    const head = check.prepare('SELECT rejection_reason FROM deliveries WHERE message_id=?');
    assert.deepEqual(
      sources.map(({ id }) => head.get(id)?.rejection_reason),
      ['unknown', 'disabled'],
    );
    assert.equal(check.prepare('SELECT count(*) AS n FROM operations').get()?.n, 5);
  } finally {
    check.close();
  }
});

test('shutdown commits an active final send without dispatching the receiver', async (t) => {
  const gate = Promise.withResolvers<void>();
  const seen: string[] = [];
  const { runtime, options } = setup(t, {
    source: () => async () => {
      await gate.promise;
      return { receiver: target, content: 'saved' };
    },
    record:
      () =>
      async ({ content }) => {
        seen.push(content);
      },
  });
  const target = runtime.spawn('target', 'record');
  runtime.send('input', { receiver: runtime.spawn('source', 'source'), content: 'work' });
  await nextTurn();
  const closing = runtime.shutdown();
  gate.resolve();
  await closing;
  assert.equal(seen.length, 0);
  const reopened = createRuntime(options);
  await nextTurn();
  await reopened.shutdown();
  assert.deepEqual(seen, ['saved']);
});

test('an oversized direct reply holds the input and publishes no result', async (t) => {
  const { runtime } = setup(t, {
    large: () => async () => ({ type: 'reply', content: 'x'.repeat(65537) }),
  });
  const receiver = runtime.spawn('agent', 'large');
  const { id } = runtime.send('request', { receiver, content: 'go' });
  await nextTurn();
  const [held] = runtime.listUnresolved();
  assert.ok(held);
  assert.equal(held.message.id, id);
  assert.equal(held.status, 'processing');
  assert.equal(runtime.request('request')?.reply, null);
  runtime.resolve(id, held.revision, 'discard');
  assert.equal(runtime.request('request')?.status, 'discarded');
  assert.equal(runtime.request('request')?.reply, null);
});
