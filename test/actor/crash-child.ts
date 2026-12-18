import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';
import { createRuntime } from '../../src/actor/runtime.ts';

export type Point =
  | 'before-send'
  | 'after-send'
  | 'after-claim'
  | 'during-handler'
  | 'after-prepare'
  | 'during-apply'
  | 'after-apply'
  | 'after-ack'
  | 'after-rejection';

export function crashAt(database: string, point: Point) {
  const child = spawnSync(process.execPath, [import.meta.filename, database, point], {
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr || `Child missed ${point}`);
  const events = child.stdout.trim().split('\n');
  assert.equal(events.pop(), point);
  return events;
}

function interrupt(point: Point) {
  // Synchronous writes survive immediate termination even when stdout is a pipe.
  writeSync(1, `${point}\n`);
  process.kill(process.pid, 'SIGKILL');
}

function beforeCommit(db: DatabaseSync, point: Point) {
  const row = db
    .prepare(`SELECT status,prepared_output AS output,rejection_reason AS reason
    FROM deliveries JOIN messages ON messages.id=message_id WHERE content='request'`)
    .get();
  switch (row?.status) {
    case 'pending':
      return point === 'before-send' ? 'before-send' : 'after-send';
    case 'processing':
      return 'after-claim';
    case 'prepared':
      return row.reason === null ? 'after-prepare' : 'after-rejection';
    case 'completed':
      if (row.output === null) {
        return 'after-ack';
      }
      return point === 'during-apply' ? 'during-apply' : 'after-apply';
    default:
      throw new Error('Expected an input delivery');
  }
}

function arm(point: Point) {
  const exec = DatabaseSync.prototype.exec;
  mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (sql !== 'COMMIT') {
      exec.call(this, sql);
      return;
    }
    // Select by the rows in this transaction so an extra commit cannot shift the crash point.
    const reached = beforeCommit(this, point);
    if (reached === point && (point === 'before-send' || point === 'during-apply')) {
      interrupt(point);
    }
    exec.call(this, sql);
    if (reached === point) {
      interrupt(point);
    }
  });
}

async function run(database: string, point: Point) {
  const runtime = createRuntime({
    database,
    behaviors: {
      source: () => async () => {
        writeSync(1, 'source\n');
        if (point === 'during-handler') {
          interrupt(point);
        }
        if (point === 'after-ack') {
          return;
        }
        return { receiver: target, content: 'result' };
      },
      target: () => async () => {
        writeSync(1, 'target\n');
      },
    },
  });
  const receiver = runtime.spawn('source', 'source');
  const target = runtime.spawn('target', 'target');
  if (point === 'after-rejection') {
    await runtime.stop(target.id);
  }
  arm(point);
  runtime.send('input', { receiver, content: 'request' });
}

if (import.meta.main) {
  const [, , DATABASE, POINT] = process.argv;
  assert.ok(DATABASE && POINT);
  await run(DATABASE, POINT as Point);
}
