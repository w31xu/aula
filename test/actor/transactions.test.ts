import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import { type TestContext, test, vi } from 'vitest';
import { createRuntime } from '../../src/actor/runtime.ts';
import type { BehaviorFactory } from '../../src/actor/types.ts';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'aula-tx-'));
  const calls: string[] = [];
  const options = {
    database: join(dir, 'actors.db'),
    behaviors: {
      work:
        () =>
        async ({ content, receiver: self }: { content: string; receiver: { id: string } }) => {
          calls.push(content);
          if (content === 'first') {
            return { receiver: self, content: 'second' };
          }
          return;
        },
    },
  };
  const runtime = createRuntime(options);
  const receiver = runtime.spawn('a', 'work');
  t.onTestFinished(async () => {
    await runtime.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { runtime, receiver, calls, options };
}

function intercept(action: (db: DatabaseSync, commit: () => void) => void) {
  const exec = DatabaseSync.prototype.exec;
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
    this: DatabaseSync,
    sql: string,
  ) {
    const execute = () => exec.call(this, sql);
    if (sql === 'COMMIT') {
      action(this, execute);
    } else {
      execute();
    }
  });
}

function sqliteError(errcode: number) {
  return Object.assign(new Error('injected'), { code: 'ERR_SQLITE_ERROR', errcode });
}

test('lost confirmation of each commit still schedules the receiver exactly once', async (t) => {
  const { runtime, receiver, calls } = setup(t);
  intercept((_, commit) => {
    commit();
    throw sqliteError(10);
  });
  const input = { receiver, content: 'first' };
  const receipt = runtime.send('1', input);
  assert.deepEqual(runtime.send('1', input), receipt);
  await tick();
  await tick();
  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(runtime.inspect(receiver.id).occupancy, 0);
  await runtime.stop(receiver.id);
  assert.equal(runtime.inspect(receiver.id).status, 'stopped');
  runtime.start(receiver.id);
  assert.equal(runtime.inspect(receiver.id).status, 'enabled');
});

test('transient rollbacks retry writes with the original output ID and no extra handler call', async (t) => {
  const { runtime, receiver, calls } = setup(t);
  const outputs = new Set<string>();
  let commits = 0;
  intercept((db, commit) => {
    const row = db
      .prepare('SELECT prepared_output AS output FROM deliveries WHERE prepared_output IS NOT NULL')
      .get();
    if (row) {
      outputs.add(String(row.output));
    }
    if (++commits % 2 === 1) {
      throw sqliteError(5);
    }
    commit();
  });
  runtime.send('1', { receiver, content: 'first' });
  await tick();
  await tick();
  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(outputs.size, 1);
  assert.equal(runtime.inspect(receiver.id).occupancy, 0);
});

test('persistent storage errors stop admission after bounded attempts', async (t) => {
  const { runtime, receiver } = setup(t);
  let attempts = 0;
  intercept(() => {
    attempts++;
    throw sqliteError(5);
  });
  assert.throws(() => runtime.send('1', { receiver, content: 'x' }), /injected/);
  assert.equal(attempts, 3);
  assert.throws(() => runtime.spawn('b', 'work'), /closed/);
  await runtime.shutdown();
});

test('unreadable confirmation stops work even if readback reports a transient error', async (t) => {
  const { runtime, receiver, options, calls } = setup(t);
  let attempts = 0;
  intercept((_, commit) => {
    attempts++;
    commit();
    throw sqliteError(10);
  });
  const prepare = DatabaseSync.prototype.prepare;
  vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (
    this: DatabaseSync,
    sql: string,
  ) {
    if (sql.startsWith('SELECT token')) {
      throw sqliteError(5);
    }
    return prepare.call(this, sql);
  });
  const input = { receiver, content: 'saved' };
  assert.throws(() => runtime.send('key', input));
  assert.equal(attempts, 1);
  assert.throws(() => runtime.send('key', input), /closed/);
  await runtime.shutdown();
  vi.restoreAllMocks();
  const reopened = createRuntime(options);
  const receipt = reopened.send('key', input);
  assert.equal(receipt.sequence, 1);
  await tick();
  await reopened.shutdown();
  assert.deepEqual(calls, ['saved']);
});

test('a collaboration result commits once when confirmation is lost', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aula-result-'));
  const database = join(dir, 'test.db');
  const behaviors: Record<string, BehaviorFactory> = {
    caller: () => async (_, ctx) => {
      ctx.request('one', { receiver: worker, content: 'ask' });
      throw new Error('held');
    },
    worker: () => async () => ({ type: 'reply', content: 'answer' }),
  };
  const runtime = createRuntime({ database, behaviors });
  t.onTestFinished(async () => {
    await runtime.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const caller = runtime.spawn('c', 'caller');
  const worker = runtime.spawn('w', 'worker');
  let lost = 0;
  intercept((connection, commit) => {
    const result = connection.prepare('SELECT id FROM messages WHERE outcome IS NOT NULL').get();
    commit();
    if (result) {
      lost++;
      throw sqliteError(10);
    }
  });
  runtime.send('req', { receiver: caller, content: 'start' });
  await tick();
  await tick();
  assert.equal(lost, 1);
  await runtime.shutdown();
  const db = new DatabaseSync(database);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE outcome='reply'").get()?.n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM outstanding').get()?.n, 1);
  db.close();
});
