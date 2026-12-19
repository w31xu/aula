import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'vitest';
import { createRuntime } from '../src/actor/runtime.ts';
import { openDatabase } from '../src/actor/storage/database.ts';
import { enqueue, recordOperation } from '../src/actor/storage/messages.ts';

export const SAMPLES = { time: 0, iterations: 101, warmupTime: 0, warmupIterations: 4 };
export function database(onFinish: TestContext['onTestFinished']) {
  const dir = mkdtempSync(join(tmpdir(), 'aula-bench-'));
  onFinish(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(join(dir, 'aula.db'));
  onFinish(() => db.close());
  return db;
}

function seed(db: DatabaseSync, history: number, depth: number) {
  const actor = db.prepare("INSERT INTO actors(id,behavior_key) VALUES(?,'bot')");
  const update = db.prepare('UPDATE deliveries SET status=? WHERE message_id=?');
  function add(
    id: string,
    receiver: string,
    status: string,
    link?: { sender: string; input: string; inReplyTo?: string },
  ) {
    const inReplyTo = link?.inReplyTo ?? null;
    const cause = link && {
      sender: link.sender,
      id: inReplyTo ?? link.input,
      localInputId: link.input,
      ...(inReplyTo === null ? {} : { outcome: 'reply' }),
    };
    const receipt = enqueue(db, { receiver, content: 'hello', inReplyTo }, id, cause);
    update.run(status, id);
    if (inReplyTo === null) {
      const key = link ? ['internal', link.input, 'request', 'work'] : ['external', 'send', id];
      recordOperation(db, JSON.stringify(key), JSON.stringify([receiver, 'hello', null]), receipt);
    }
  }
  db.exec('BEGIN');
  for (let i = 0; i <= depth; i++) {
    actor.run(`a${i}`);
  }
  for (let i = 0; i < history; i++) {
    const input = `done${i}`;
    add(input, 'a0', 'completed');
    add(`${input}c`, 'a1', 'completed', { sender: 'a0', input });
    add(`${input}r`, 'a0', 'completed', { sender: 'a1', input, inReplyTo: `${input}c` });
  }
  for (let i = 0; i < 100; i++) {
    let input = `job${i}`;
    add(input, 'a0', 'deferred');
    for (let level = 1; level <= depth; level++) {
      const id = `${input}x`;
      add(id, `a${level}`, level === depth ? 'pending' : 'deferred', {
        sender: `a${level - 1}`,
        input,
      });
      input = id;
    }
  }
  db.exec('COMMIT');
}

export function backlog(onFinish: TestContext['onTestFinished'], history: number, depth = 1) {
  const db = database(onFinish);
  seed(db, history, depth);
  const runtime = createRuntime({
    database: db,
    deferDispatch: true,
    behaviors: {
      bot: () => async () => {
        throw new Error('Unexpected dispatch');
      },
    },
  });
  onFinish(() => runtime.shutdown());
  assert.equal(runtime.inspect('a0').outstanding, 100);
  assert.equal(runtime.inspect(`a${depth}`).pending, 100);
  return { db, runtime };
}
