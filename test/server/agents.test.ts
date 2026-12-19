import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { stringify } from 'smol-toml';
import { call } from '../../src/cli/client.ts';
import { installation, reviewer } from './fixture.ts';

test('agent names resolve once and saved definitions outlive changed defaults', async (t) => {
  const f = installation(t);
  const stop = await f.start();
  const created = f.cli(
    '--json',
    'create',
    'review',
    '--role',
    'worker',
    '--backend',
    'codex',
    '--workspace',
    '.',
    '--instructions',
    'Review.',
  );
  assert.equal(created.status, 0, created.stderr);
  const agent = JSON.parse(created.stdout);
  assert.equal(agent.workspace, resolve('.'));
  assert.equal(agent.instructions, 'Review.');
  assert.equal(agent.status, 'enabled');
  assert.equal(f.cli('create', 'review', '--role', 'bot', '--backend', 'codex').status, 1);
  assert.equal(f.cli('create', 'bad', '--role', 'bot', '--backend', 'pi').status, 1);
  f.configure('next');
  const second = JSON.parse(
    f.cli('--json', 'create', agent.id, '--role', 'bot', '--backend', 'codex').stdout,
  );
  assert.equal(second.model, 'test-model');
  assert.notEqual(second.id, agent.id);
  assert.equal(JSON.parse(f.cli('--json', 'inspect', agent.id).stdout).id, second.id);
  await stop();
  const end = await f.start();
  assert.deepEqual(JSON.parse(f.cli('--json', 'inspect', 'review').stdout), agent);
  assert.equal(
    JSON.parse(f.cli('--json', 'create', 'fresh', '--role', 'bot', '--backend', 'codex').stdout)
      .model,
    'next',
  );
  assert.equal(JSON.parse(f.cli('--json', 'list', '--all').stdout).length, 3);
  assert.equal(f.cli('inspect', 'missing').status, 1);
  await end();
});

test('recovery resumes creation with stable IDs and refuses a missing published binding', async (t) => {
  const f = installation(t);
  const stop = await f.start();
  const original = JSON.parse(
    f.cli('--json', 'create', 'a', '--role', 'bot', '--backend', 'codex').stdout,
  );
  await stop();
  const db = new DatabaseSync(f.paths.database);
  writeFileSync(join(original.workspace, 'SOUL.md'), 'edit');
  rmSync(join(original.workspace, 'skills'), { recursive: true });
  db.exec("UPDATE agents SET stage='creating', actor_id=NULL; DELETE FROM bindings");
  db.close();
  const restart = await f.start();
  const after = JSON.parse(f.cli('--json', 'inspect', 'a').stdout);
  assert.equal(after.id, original.id);
  assert.equal(readFileSync(join(after.workspace, 'SOUL.md'), 'utf8'), 'edit');
  assert.deepEqual(readdirSync(join(after.workspace, 'skills')), []);
  await restart();
  db.open();
  db.exec("UPDATE agents SET stage='creating'");
  db.close();
  const end = await f.start();
  assert.deepEqual(JSON.parse(f.cli('--json', 'inspect', 'a').stdout), after);
  await end();
  db.open();
  assert.equal(db.prepare('SELECT count(*) AS n FROM actors').get()?.n, 1);
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM bindings WHERE reference IS NULL').get()?.n,
    1,
  );
  db.exec('DELETE FROM bindings');
  db.close();
  assert.equal(f.rejected().status, 1);
});

test('concurrent name reservations publish exactly one agent', async (t) => {
  const f = installation(t);
  const stop = await f.start();
  const create = () =>
    call(f.paths.home, '/agents', 'POST', { name: 'review', role: 'bot', backend: 'codex' });
  const results = await Promise.allSettled([create(), create()]);
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal(JSON.parse(f.cli('--json', 'list', '--all').stdout).length, 1);
  await stop();
});

test('inspect keeps other backend references private', async (t) => {
  const f = installation(t);
  writeFileSync(f.paths.file, stringify({ backends: { pi: { model: 'test-model' } } }));
  const stop = await f.start();
  assert.equal(f.cli('create', 'review', '--role', 'bot', '--backend', 'pi').status, 0);
  await stop();
  const db = new DatabaseSync(f.paths.database);
  db.exec("UPDATE bindings SET reference='private-session.jsonl'");
  db.close();
  const close = await f.start();
  const result = f.cli('--json', 'inspect', 'review');
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).backendSessionBound, true);
  const text = f.cli('inspect', 'review').stdout;
  assert.match(text, /Backend Session +bound/u);
  assert.doesNotMatch(result.stdout + text, /private-session|backendSessionId|Backend Session ID/u);
  await close();
});

test('operators manage workers but cannot submit external requests to them', async (t) => {
  const f = installation(t);
  const stop = await f.start();
  const worker = JSON.parse(
    f.cli(
      '--json',
      'create',
      'w',
      '--role',
      'worker',
      '--workspace',
      f.paths.home,
      '--backend',
      'codex',
    ).stdout,
  );
  assert.equal(worker.role, 'worker');
  await assert.rejects(
    call(f.paths.home, '/requests', 'POST', {
      agentId: worker.id,
      requestId: 'refused',
      content: 'hello',
    }),
    /worker/i,
  );
  const rejected = f.cli('send', 'w', 'hello', '--detach', '--id', 'unused');
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, '');
  assert.match(rejected.stderr, /^Expected a bot, got worker "w"/u);
  assert.ok(rejected.stderr.includes(`aula --home=${f.paths.home} list --bots`));
  assert.doesNotMatch(rejected.stderr, /unused/u);
  assert.equal(f.cli('show', 'refused').status, 1);
  assert.equal(f.cli('stop', 'w').status, 0);
  await stop();
});
test('bot instructions change only with a new session', async (t) => {
  const f = await reviewer(t);
  const dir = join(f.paths.home, 'bots', f.agent.id);
  assert.equal(f.agent.workspace, dir);
  const file = join(dir, 'SOUL.md');
  assert.equal(readFileSync(file, 'utf8'), '');
  writeFileSync(file, 'first');
  assert.equal(f.cli('send', 'review', 'hello').status, 0);
  writeFileSync(file, 'second');
  await f.stop();
  const end = await f.start();
  assert.equal(f.cli('send', 'review', 'hello').status, 0);
  assert.equal(f.cli('reset', 'review').status, 0);
  assert.equal(f.cli('send', 'review', 'hello').status, 0);
  const prompts = readFileSync(join(dir, 'instructions'), 'utf8').trim().split('\n');
  assert.deepEqual(
    prompts.map((line) => JSON.parse(line).split('\n')[0]),
    ['first', 'first', 'second'],
  );
  assert.equal(f.cli('reset', 'review').status, 0);
  rmSync(file);
  assert.equal(f.cli('send', 'review', 'hello').status, 1);
  writeFileSync(file, 'recovered');
  const [held] = JSON.parse(f.cli('--json', 'doctor', 'held', '--all').stdout);
  assert.equal(
    f.cli('doctor', 'resolve', held.message.id, 'retry', '--revision', String(held.revision))
      .status,
    0,
  );
  assert.equal(f.cli('send', 'review', 'hello').status, 0);
  assert.match(readFileSync(join(dir, 'instructions'), 'utf8'), /recovered/);
  await end();
});

test('a failed provider turn preserves the instruction snapshot for retry', async (t) => {
  const f = await reviewer(t);
  const file = join(f.agent.workspace, 'SOUL.md');
  writeFileSync(file, 'before');
  assert.equal(f.cli('send', 'review', 'exit').status, 1);
  writeFileSync(file, 'after');
  const [held] = JSON.parse(f.cli('--json', 'doctor', 'held', '--all').stdout);
  assert.equal(
    f.cli('doctor', 'resolve', held.message.id, 'retry', '--revision', String(held.revision))
      .status,
    0,
  );
  assert.equal(f.cli('send', 'review', 'hello').status, 1);
  const prompts = readFileSync(join(f.agent.workspace, 'instructions'), 'utf8').trim().split('\n');
  assert.deepEqual(
    prompts.map((x) => JSON.parse(x).split('\n')[0]),
    ['before', 'before'],
  );
  await f.stop();
});
