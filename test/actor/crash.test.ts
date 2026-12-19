import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { type TestContext, test } from 'vitest';
import { createRuntime } from '../../src/actor/runtime.ts';
import { openDatabase } from '../../src/actor/storage/database.ts';
import { crashAt, type Point } from './crash-child.ts';

function interrupt(t: TestContext, point: Point) {
  const dir = mkdtempSync(join(tmpdir(), 'aula-crash-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'actors.db');
  const calls = crashAt(database, point);
  const options = {
    database,
    behaviors: {
      source:
        () =>
        async ({ content }: { content: string }) => {
          calls.push(content === 'request' ? 'source' : content);
        },
      target: () => async () => {
        calls.push('target');
      },
    },
  };
  const db = openDatabase(database);
  try {
    const rows = db
      .prepare(`SELECT m.id,m.content,d.status,d.attempt,d.prepared_output AS output,
      d.rejection_reason AS reason FROM messages m JOIN deliveries d ON m.id=d.message_id ORDER BY m.rowid`)
      .all();
    const operations = db.prepare('SELECT identity,result FROM operations ORDER BY rowid').all();
    const deliveries = db.prepare('SELECT count(*) AS n FROM deliveries').get();
    assert.equal(deliveries?.n, rows.length);
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get()?.n, rows.length);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    return { options, calls, rows, operations };
  } finally {
    db.close();
  }
}

for (const POINT of ['before-send', 'after-send'] as const) {
  test(`${POINT}: acceptance is atomic and a repeated request runs once`, async (t) => {
    const { options, calls, rows, operations } = interrupt(t, POINT);
    const isCommitted = POINT === 'after-send';
    assert.equal(rows.length, isCommitted ? 1 : 0);
    assert.equal(operations.length, isCommitted ? 3 : 2);
    assert.equal(calls.length, 0);
    const runtime = createRuntime(options);
    try {
      const receiver = runtime.spawn('source', 'source');
      const receipt = runtime.send('input', { receiver, content: 'request' });
      if (isCommitted) {
        assert.equal(rows[0]?.id, receipt.id);
        assert.equal(rows[0]?.status, 'pending');
      }
      assert.equal(receipt.sequence, 1);
      await tick();
      assert.deepEqual(calls, ['source']);
      assert.equal(runtime.inspect(receiver.id).occupancy, 0);
    } finally {
      await runtime.shutdown();
    }
  });
}

for (const POINT of ['after-claim', 'during-handler'] as const) {
  test(`${POINT}: recovery holds the input until explicit retry`, async (t) => {
    const { options, calls, rows } = interrupt(t, POINT);
    assert.equal(rows[0]?.status, 'processing');
    assert.equal(rows[0]?.attempt, 1);
    const expected = POINT === 'after-claim' ? 0 : 1;
    assert.equal(calls.length, expected);
    const runtime = createRuntime(options);
    try {
      const [held] = runtime.listUnresolved();
      assert.ok(held);
      assert.equal(held.message.id, rows[0]?.id);
      assert.equal(held.reason, 'unknown_outcome');
      runtime.send('next', { receiver: held.message.receiver, content: 'later' });
      await tick();
      assert.equal(calls.length, expected);
      runtime.resolve(held.message.id, held.revision, 'retry');
      await tick();
      await tick();
      assert.deepEqual(calls.slice(expected), ['source', 'later']);
      assert.equal(runtime.listUnresolved().length, 0);
    } finally {
      await runtime.shutdown();
    }
  });
}

for (const POINT of ['after-prepare', 'during-apply', 'after-apply'] as const) {
  test(`${POINT}: recovery delivers one saved output without rerunning the source`, async (t) => {
    const { options, calls, rows, operations } = interrupt(t, POINT);
    const isCommitted = POINT === 'after-apply';
    const source = rows[0];
    assert.ok(source);
    assert.equal(typeof source.id, 'string');
    assert.equal(source.status, isCommitted ? 'completed' : 'prepared');
    assert.equal(rows.length, isCommitted ? 2 : 1);
    assert.equal(operations.length, isCommitted ? 4 : 3);
    const saved = JSON.parse(String(source.output));
    if (isCommitted) {
      assert.equal(rows[1]?.id, saved.id);
    }
    assert.deepEqual(calls, ['source']);
    for (let pass = 0; pass < 2; pass++) {
      const runtime = createRuntime(options);
      await tick();
      await runtime.shutdown();
    }
    assert.deepEqual(calls, ['source', 'target']);
    const db = openDatabase(options.database);
    try {
      const outgoing = db
        .prepare('SELECT id,sender_id,causation_id,content FROM messages WHERE causation_id=?')
        .all(String(source.id));
      assert.equal(outgoing.length, 1);
      assert.equal(outgoing[0]?.id, saved.id);
      assert.equal(outgoing[0]?.content, 'result');
      const op = db
        .prepare('SELECT result FROM operations WHERE identity=?')
        .get(JSON.stringify(['final', source.id]));
      assert.deepEqual(JSON.parse(String(op?.result)), { id: saved.id, sequence: 1 });
      assert.equal(
        db
          .prepare("SELECT count(*) AS n FROM deliveries WHERE status='completed' AND attempt=1")
          .get()?.n,
        2,
      );
    } finally {
      db.close();
    }
  });
}

test('after-ack: a completed input never runs again', async (t) => {
  const { options, calls, rows } = interrupt(t, 'after-ack');
  assert.equal(rows[0]?.status, 'completed');
  const runtime = createRuntime(options);
  await tick();
  await runtime.shutdown();
  assert.deepEqual(calls, ['source']);
});

test('after-rejection: restarting the target still requires an explicit reapply', async (t) => {
  const { options, calls, rows, operations } = interrupt(t, 'after-rejection');
  assert.equal(rows[0]?.status, 'prepared');
  assert.equal(rows[0]?.reason, 'disabled');
  assert.equal(operations.length, 3);
  const runtime = createRuntime(options);
  try {
    const receiver = runtime.spawn('target', 'target');
    runtime.start(receiver.id);
    await tick();
    assert.deepEqual(calls, ['source']);
    const [held] = runtime.listUnresolved();
    assert.ok(held);
    runtime.resolve(held.message.id, held.revision, 'reapply');
    await tick();
    assert.deepEqual(calls, ['source', 'target']);
  } finally {
    await runtime.shutdown();
  }
});
