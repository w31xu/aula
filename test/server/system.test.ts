import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parse, stringify } from 'smol-toml';
import { call } from '../../src/cli/client.ts';
import { reviewer } from './fixture.ts';

function events(home: string) {
  return readFileSync(join(home, 'events'), 'utf8').split('\n');
}

test('one installation resumes only until reset and retains results after retirement', async (t) => {
  const f = await reviewer(t);
  const send = (id: string) => f.cli('send', 'review', 'hello', '--id', id);
  assert.equal(send('one').stdout, 'OK\n');
  assert.deepEqual(await f.stop('SIGINT'), [0, null]);
  const stop = await f.start();
  assert.equal(send('two').stdout, 'OK\n');
  assert.equal(JSON.parse(f.cli('--json', 'show', 'one').stdout).reply, 'OK');
  assert.equal(f.cli('reset', 'review').status, 0);
  assert.equal(send('three').stdout, 'OK\n');
  assert.equal(f.cli('remove', 'review').status, 0);
  assert.deepEqual(
    events(f.paths.home).filter((x) => x.startsWith('thread/')),
    ['thread/start', 'thread/resume', 'thread/start'],
  );
  assert.equal(JSON.parse(f.cli('--json', 'show', 'two').stdout).reply, 'OK');
  assert.deepEqual(await stop(), [0, null]);
});

test('abrupt exit holds interrupted turns and resumes only eligible inputs', async (t) => {
  const f = await reviewer(t);
  const { home } = f.paths;
  const create = (name: string) =>
    JSON.parse(
      f.cli('--json', 'create', name, '--backend', 'codex', '--instructions', 'Review changes.')
        .stdout,
    );
  const other = create('other');
  create('disabled');
  assert.equal(f.cli('stop', 'disabled').status, 0);
  assert.equal(f.cli('send', 'review', 'hello', '--id', 'done').status, 0);
  assert.equal(f.cli('send', 'review', 'cancel', '--id', 'interrupted', '--detach').status, 0);
  assert.equal(f.cli('send', 'review', 'hello', '--id', 'blocked', '--detach').status, 0);
  await call(home, '/requests', 'POST', {
    requestId: 'queued',
    content: 'hello',
    agentId: other.id,
  });
  assert.equal(JSON.parse(f.cli('--json', 'show', 'interrupted').stdout).status, 'running');
  assert.equal(JSON.parse(f.cli('--json', 'show', 'queued').stdout).status, 'pending');
  for (let i = 0; i < 200 && events(home).filter((x) => x === 'turn/start').length < 2; i++) {
    await delay(10);
  }
  assert.equal(events(home).filter((x) => x === 'turn/start').length, 2);
  await f.stop('SIGKILL');
  const stop = await f.start();
  assert.equal(JSON.parse(f.cli('--json', 'show', 'done').stdout).reply, 'OK');
  assert.equal(JSON.parse(f.cli('--json', 'show', 'blocked').stdout).reason, 'unknown_outcome');
  assert.equal(JSON.parse(f.cli('--json', 'inspect', 'disabled').stdout).status, 'stopped');
  assert.equal(f.cli('send', 'other', 'hello', '--id', 'queued').stdout, 'OK\n');
  assert.equal(events(home).filter((x) => x === 'turn/start').length, 3);
  await stop();
});

test('shutdown drains a live turn without claiming the next input', async (t) => {
  const f = await reviewer(t);
  const { home, socket } = f.paths;
  for (const content of ['paused', 'hello']) {
    await call(home, '/requests', 'POST', { requestId: content, content, agentId: f.agent.id });
  }
  assert.equal(JSON.parse(f.cli('--json', 'show', 'paused').stdout).status, 'running');
  const exiting = f.stop();
  for (let i = 0; i < 100 && existsSync(socket); i++) {
    await delay(10);
  }
  writeFileSync(join(home, 'release'), '');
  assert.deepEqual(await exiting, [0, null]);
  const db = new DatabaseSync(f.paths.database);
  const rows = db.prepare('SELECT status FROM deliveries ORDER BY sequence').all();
  db.close();
  assert.deepEqual(
    rows.map((row) => row.status),
    ['completed', 'pending'],
  );
});

test('fatal storage failures stop admission, omit sensitive data and hold the input', {
  timeout: 10000,
}, async (t) => {
  const f = await reviewer(t);
  await f.stop();
  const db = new DatabaseSync(f.paths.database);
  db.exec(`CREATE TRIGGER reject_ack BEFORE UPDATE ON deliveries WHEN NEW.status='completed'
 BEGIN SELECT RAISE(ABORT,'private storage detail'); END;`);
  db.close();
  const stop = await f.start();
  assert.equal(f.cli('send', 'review', 'private input', '--id', 'lost', '--detach').status, 0);
  assert.deepEqual(await stop.exit, [1, null]);
  const failure = JSON.parse(stop.logs().trim());
  assert.equal(failure.level, 'error');
  assert.equal(failure.operation, 'storage');
  assert.equal(failure.reason, 'storage_failure');
  assert.equal(failure.actorId, f.agent.id);
  assert.ok(failure.messageId);
  assert.doesNotMatch(stop.logs(), /private/);
  assert.equal(f.cli('list', '--all').status, 1);
  const close = await f.start();
  assert.equal(JSON.parse(f.cli('--json', 'show', 'lost').stdout).status, 'blocked');
  await close();
});

test('logs omit raw provider errors and request content', async (t) => {
  const f = await reviewer(t);
  const result = f.cli('send', 'review', 'exit', '--id', 'broken');
  assert.equal(result.status, 1);
  await f.stop();
  const event = JSON.parse(f.stop.logs().trim());
  assert.deepEqual(event, {
    level: 'error',
    operation: 'handler',
    actorId: f.agent.id,
    messageId: event.messageId,
    reason: 'handler_failure',
  });
  assert.ok(event.messageId);
  assert.doesNotMatch(f.stop.logs() + result.stderr, /private provider error|exit/);
});

test('shutdown stops dispatch while another agent is still being reset', async (t) => {
  const f = await reviewer(t);
  const { home, socket, file, database } = f.paths;
  await f.stop();
  writeFileSync(
    file,
    stringify({ ...parse(readFileSync(file, 'utf8')), runtime: { concurrency: 2 } }),
  );
  const stop = await f.start();
  const workspace = join(home, 'other');
  mkdirSync(workspace);
  const other = JSON.parse(
    f.cli(
      '--json',
      'create',
      'other',
      '--backend',
      'codex',
      '--instructions',
      'Review changes.',
      '--workspace',
      workspace,
    ).stdout,
  );
  const send = (agentId: string, content: string, requestId: string) =>
    call(home, '/requests', 'POST', { agentId, content, requestId });
  await send(f.agent.id, 'paused', 'first');
  await send(other.id, 'paused', 'second');
  await send(other.id, 'hello', 'third');
  const path = `/agents/${f.agent.id}`;
  const reset = call(home, `${path}/reset`, 'POST', { expectedSessionId: f.agent.sessionId }).catch(
    () => undefined,
  );
  for (
    let i = 0;
    i < 100 && (await call<{ status: string }>(home, path)).status !== 'stopped';
    i++
  ) {
    await delay(10);
  }
  assert.equal((await call<{ status: string }>(home, path)).status, 'stopped');
  const exiting = stop();
  await reset;
  assert.equal(existsSync(socket), false);
  writeFileSync(join(workspace, 'release'), '');
  for (let i = 0; i < 50; i++) {
    if (
      existsSync(join(workspace, 'events')) &&
      events(workspace).filter((x) => x === 'turn/start').length === 2
    ) {
      break;
    }
    await delay(10);
  }
  writeFileSync(join(home, 'release'), '');
  assert.deepEqual(await exiting, [0, null]);
  const db = new DatabaseSync(database);
  const last = db
    .prepare('SELECT status FROM deliveries WHERE actor_id=? ORDER BY sequence DESC LIMIT 1')
    .get(other.id);
  const session = db.prepare('SELECT session_id FROM bindings WHERE agent_id=?').get(f.agent.id);
  db.close();
  assert.notEqual(session?.session_id, f.agent.sessionId);
  assert.equal(last?.status, 'pending');
});

for (const PROMPT of ['cancel', 'ignore']) {
  test(`a timed out provider holds its input and frees the only slot (${PROMPT})`, {
    timeout: 15000,
  }, async (t) => {
    const f = await reviewer(t);
    await f.stop();
    appendFileSync(f.paths.file, '\n[runtime]\nhandler_timeout_ms = 1200\n');
    const stop = await f.start();
    assert.match(f.cli('doctor', 'configs').stdout, /runtime\.handler_timeout_ms\s+1200\s+file/);
    assert.equal(
      f.cli('create', 'second', '--backend', 'codex', '--instructions', 'Review changes.').status,
      0,
    );
    assert.equal(f.cli('send', 'review', PROMPT, '--id', 'slow', '--detach').status, 0);
    assert.equal(f.cli('send', 'second', 'hello').stdout, 'OK\n');
    const [head] = JSON.parse(f.cli('--json', 'doctor', 'held', '--all').stdout);
    assert.equal(head.reason, 'handler_timeout');
    assert.equal(head.attempt, 1);
    assert.ok(events(f.paths.home).includes('turn/interrupt'));
    assert.equal(events(f.paths.home).filter((x) => x === 'turn/start').length, 2);
    assert.deepEqual(await stop(), [0, null]);
  });
}
