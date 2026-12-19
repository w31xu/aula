import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { type TestContext, test } from 'vitest';
import { call, RequestRejectedError } from '../../src/cli/client.ts';
import { reviewer } from './fixture.ts';

async function restart(t: TestContext, sql: string) {
  const f = await reviewer(t);
  await f.stop();
  const db = new DatabaseSync(f.paths.database);
  db.exec(sql);
  db.close();
  const stop = await f.start();
  return { ...f, stop };
}

test('a missing factory rejects start and reset without affecting the session or other agents', async (t) => {
  const f = await restart(t, "UPDATE actors SET behavior_key='missing', status='failed'");
  const path = `/agents/${f.agent.id}`;
  await assert.rejects(call(f.paths.home, `${path}/start`, 'POST'), RequestRejectedError);
  await assert.rejects(
    call(f.paths.home, `${path}/reset`, 'POST', { expectedSessionId: f.agent.sessionId }),
    RequestRejectedError,
  );
  const current = await call<{ sessionId: string; status: string }>(f.paths.home, path);
  assert.equal(current.sessionId, f.agent.sessionId);
  assert.equal(current.status, 'failed');
  assert.equal(f.cli('create', 'other', '--role', 'bot', '--backend', 'codex').status, 0);
  await f.stop();
});

test('unexpected request errors stay local and omit internal details', async (t) => {
  const f = await restart(
    t,
    "CREATE TRIGGER damage_definition AFTER INSERT ON agents WHEN NEW.name='broken' BEGIN UPDATE agents SET definition='private invalid JSON' WHERE creation_id=NEW.creation_id; END;",
  );
  await assert.rejects(
    call(f.paths.home, '/agents', 'POST', { name: 'broken', role: 'bot', backend: 'codex' }),
    { message: 'Server failure' },
  );
  assert.equal(f.cli('create', 'other', '--role', 'bot', '--backend', 'codex').status, 0);
  await f.stop();
});

test('a registry write failure still shuts down the server', { timeout: 10000 }, async (t) => {
  const f = await restart(
    t,
    `CREATE TRIGGER reject_create BEFORE INSERT ON agents
    BEGIN SELECT RAISE(ABORT,'private failure'); END;`,
  );
  await assert.rejects(
    call(f.paths.home, '/agents', 'POST', { name: 'other', role: 'bot', backend: 'codex' }),
    {
      message: 'Server failure',
    },
  );
  assert.deepEqual(await f.stop.exit, [1, null]);
  assert.equal(JSON.parse(f.stop.logs()).reason, 'storage_failure');
});

test('a binding write failure during a turn stops admission', { timeout: 10000 }, async (t) => {
  const f = await restart(
    t,
    `CREATE TRIGGER reject_bind BEFORE UPDATE ON bindings
    BEGIN SELECT RAISE(ABORT,'private failure'); END;`,
  );
  assert.equal(f.cli('send', 'review', 'hello').status, 1);
  assert.deepEqual(await f.stop.exit, [1, null]);
  const failure = JSON.parse(f.stop.logs());
  assert.equal(failure.reason, 'storage_failure');
  assert.equal(failure.actorId, f.agent.id);
  const db = new DatabaseSync(f.paths.database);
  t.onTestFinished(() => db.close());
  const message = db.prepare('SELECT id FROM messages').get();
  assert.ok(message);
  assert.equal(failure.messageId, message.id);
  assert.equal(db.prepare('SELECT rejection_reason FROM deliveries').get()?.rejection_reason, null);
  assert.doesNotMatch(f.stop.logs(), /private failure/);
});

test('a binding failure prevents another in-flight turn from committing', {
  timeout: 12000,
}, async (t) => {
  const f = await reviewer(t);
  assert.equal(f.cli('create', 'second', '--role', 'bot', '--backend', 'codex').status, 0);
  await f.stop();
  appendFileSync(f.paths.file, '\n[runtime]\nconcurrency = 2\n');
  const db = new DatabaseSync(f.paths.database);
  db.exec(`CREATE TRIGGER reject_second BEFORE UPDATE ON bindings
    WHEN OLD.agent_id=(SELECT actor_id FROM agents WHERE name='second')
    BEGIN SELECT RAISE(ABORT,'reject binding'); END;`);
  db.close();
  const stop = await f.start();
  assert.equal(f.cli('send', 'review', 'paused', '--detach').status, 0);
  const events = join(f.agent.workspace, 'events');
  for (let i = 0; i < 200; i++) {
    if (existsSync(events) && readFileSync(events, 'utf8').includes('paused')) {
      break;
    }
    await delay(10);
  }
  assert.match(readFileSync(events, 'utf8'), /paused/);
  assert.equal(f.cli('send', 'second', 'hello').status, 1);
  writeFileSync(join(f.agent.workspace, 'release'), '');
  assert.deepEqual(await stop.exit, [1, null]);
  db.open();
  t.onTestFinished(() => db.close());
  const rows = db
    .prepare(
      "SELECT count(*) AS n FROM deliveries WHERE status='processing' AND rejection_reason IS NULL",
    )
    .get();
  assert.equal(rows?.n, 2);
  assert.equal(JSON.parse(stop.logs()).reason, 'storage_failure');
});
