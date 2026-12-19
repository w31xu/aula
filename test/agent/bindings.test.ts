import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import { type TestContext, test, vi } from 'vitest';
import { createRuntime } from '../../src/actor/runtime.ts';
import { createBindings } from '../../src/agent/bindings.ts';

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'aula-sessions-'));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('binding initialization leaves the connection under caller control', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.throws(() => createBindings(db), /database file/);
    assert.equal(db.isOpen, true);
  } finally {
    db.close();
  }
});

test('reopens new and bound sessions and rejects stale bindings', (t) => {
  const file = join(directory(t), 'bindings.db');
  const db = new DatabaseSync(file);
  const initial = createBindings(db);
  assert.throws(() => initial.read('a'), /Missing/);
  initial.provision('a');
  db.close();
  db.open();
  const reopened = createBindings(db);
  const first = reopened.read('a');
  assert.equal(first.reference, null);
  reopened.bind(first, 'thread');
  reopened.provision('a');
  assert.throws(() => reopened.bind(first, 'other'), /Stale/);
  db.close();
  db.open();
  const restored = createBindings(db);
  assert.deepEqual(restored.read('a'), { ...first, reference: 'thread' });
  db.close();
});

test('replacement preserves pending work and refuses held or retried heads', async (t) => {
  const dir = directory(t);
  const db = new DatabaseSync(join(dir, 'sessions.db'));
  const bindings = createBindings(db);
  const runtime = createRuntime({
    database: join(dir, 'actors.db'),
    behaviors: {
      job: () => async () => {
        throw new Error('hold');
      },
    },
  });
  const actor = runtime.spawn('agent', 'job');
  const id = actor.id;
  bindings.provision(id);
  const previous = bindings.read(id);
  bindings.bind(previous, 'thread');
  await runtime.stop(id);
  runtime.start(id);
  runtime.send('first', { receiver: actor, content: 'task' });
  await bindings.replaceSession(runtime, id);
  assert.equal(runtime.inspect(id).status, 'enabled');
  const fresh = bindings.read(id);
  assert.notEqual(previous.sessionId, fresh.sessionId);
  assert.equal(fresh.reference, null);
  assert.throws(() => bindings.bind(previous, 'stale'), /Stale/);
  await tick();
  await assert.rejects(bindings.replaceSession(runtime, id), /unresolved/i);
  const [held] = runtime.listUnresolved();
  assert.ok(held);
  runtime.resolve(held.message.id, held.revision, 'retry');
  await assert.rejects(bindings.replaceSession(runtime, id), /unresolved/i);
  assert.equal(runtime.inspect(id).status, 'stopped');
  assert.deepEqual(bindings.read(id), fresh);
  await runtime.shutdown();
  db.close();
});

test('a failed replacement leaves the actor stopped and its old binding readable', async (t) => {
  const dir = directory(t);
  const file = join(dir, 'sessions.db');
  const db = new DatabaseSync(file);
  const bindings = createBindings(db);
  const runtime = createRuntime({
    database: join(dir, 'actors.db'),
    behaviors: { job: () => async () => {} },
  });
  const { id } = runtime.spawn('agent', 'job');
  bindings.provision(id);
  const original = bindings.read(id);
  db.close();
  await assert.rejects(bindings.replaceSession(runtime, id));
  assert.equal(runtime.inspect(id).status, 'stopped');
  db.open();
  const recovered = createBindings(db);
  assert.deepEqual(recovered.read(id), original);
  await recovered.replaceSession(runtime, id);
  assert.notEqual(recovered.read(id).sessionId, original.sessionId);
  await runtime.shutdown();
  db.close();
});

test('a lost confirmation after replacement can be reconciled before start', async (t) => {
  const dir = directory(t);
  const file = join(dir, 'bindings.db');
  const db = new DatabaseSync(file);
  const bindings = createBindings(db);
  const runtime = createRuntime({
    database: join(dir, 'actors.db'),
    behaviors: { job: () => async () => {} },
  });
  const { id } = runtime.spawn('new', 'job');
  bindings.provision(id);
  const original = bindings.read(id);
  const prepare = DatabaseSync.prototype.prepare;
  const fault = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (
    this: DatabaseSync,
    sql: string,
  ) {
    if (sql.startsWith('SELECT session_id')) {
      throw new Error('Readback failed');
    }
    return prepare.call(this, sql);
  });
  await assert.rejects(bindings.replaceSession(runtime, id), /Readback failed/);
  fault.mockRestore();
  assert.equal(runtime.inspect(id).status, 'stopped');
  db.close();
  db.open();
  const recovered = createBindings(db);
  assert.notEqual(recovered.read(id).sessionId, original.sessionId);
  runtime.start(id);
  await runtime.shutdown();
  db.close();
});
