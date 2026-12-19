import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createRuntime } from '../../src/actor/runtime.ts';
import { reviewer } from './fixture.ts';

for (const FAILURE of ['binding', 'listen']) {
  test(`startup leaves pending work untouched on ${FAILURE} failure`, async (t) => {
    const f = await reviewer(t);
    await f.stop();
    const { database, socket } = f.paths;
    const runtime = createRuntime({ database, behaviors: {}, deferDispatch: true });
    runtime.send('pending', { receiver: { id: f.agent.id }, content: 'hello' });
    await runtime.shutdown();
    const db = new DatabaseSync(database);
    if (FAILURE === 'binding') {
      db.exec('DELETE FROM bindings');
    } else {
      writeFileSync(socket, 'occupied');
    }
    db.close();
    assert.equal(f.rejected().status, 1);
    db.open();
    t.after(() => db.close());
    assert.equal(db.prepare('SELECT attempt FROM deliveries').get()?.attempt, 0);
    assert.equal(db.prepare('SELECT status FROM actors').get()?.status, 'enabled');
  });
}

test('a deleted workspace blocks the input without falling back to another directory', async (t) => {
  const f = await reviewer(t);
  const workspace = join(f.paths.home, 'temporary');
  mkdirSync(workspace);
  assert.equal(
    f.cli('create', 'temporary', '--backend', 'codex', '--workspace', workspace).status,
    0,
  );
  rmdirSync(workspace);
  assert.equal(f.cli('send', 'temporary', 'hello', '--id', 'missing').status, 1);
  const result = JSON.parse(f.cli('--json', 'show', 'missing').stdout);
  assert.equal(result.reason, 'handler_failure');
  assert.equal(existsSync(join(f.paths.home, 'events')), false);
  await f.stop();
});
