import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'vitest';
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
    t.onTestFinished(() => db.close());
    assert.equal(db.prepare('SELECT attempt FROM deliveries').get()?.attempt, 0);
    assert.equal(db.prepare('SELECT status FROM actors').get()?.status, 'enabled');
  });
}

test('a deleted workspace blocks the input without falling back to another directory', async (t) => {
  const f = await reviewer(t);
  const { workspace } = JSON.parse(
    f.cli('--json', 'create', 'temporary', '--role', 'bot', '--backend', 'codex').stdout,
  );
  rmSync(workspace, { recursive: true });
  assert.equal(f.cli('send', 'temporary', 'hello', '--id', 'missing').status, 1);
  const result = JSON.parse(f.cli('--json', 'show', 'missing').stdout);
  assert.equal(result.reason, 'handler_failure');
  assert.equal(existsSync(join(f.agent.workspace, 'events')), false);
  await f.stop();
});

test('worker factory preserves project instructions and fails if its directory disappears', async (t) => {
  const f = await reviewer(t);
  const dir = join(f.paths.home, 'project');
  mkdirSync(dir);
  const result = f.cli(
    '--json',
    'create',
    'worker',
    '--role',
    'worker',
    '--backend',
    'codex',
    '--workspace',
    dir,
    '--instructions',
    'Review changes.',
  );
  const { id } = JSON.parse(result.stdout);
  assert.deepEqual(readdirSync(dir), []);
  await f.stop();
  async function run(key: string) {
    const runtime = createRuntime({
      database: f.paths.database,
      behaviors: {},
      deferDispatch: true,
    });
    runtime.send(key, { receiver: { id }, content: 'hello' });
    await runtime.shutdown();
    const stop = await f.start();
    try {
      for (let i = 0; i < 100; i++) {
        const data = JSON.parse(f.cli('--json', 'show', key).stdout);
        if (['completed', 'blocked'].includes(data.status)) {
          return data;
        }
        await delay(10);
      }
      throw new Error('Worker did not settle');
    } finally {
      await stop();
    }
  }
  assert.equal((await run('present')).reply, 'OK');
  rmSync(dir, { recursive: true });
  assert.equal((await run('missing')).reason, 'handler_failure');
  assert.equal(existsSync(dir), false);
});
