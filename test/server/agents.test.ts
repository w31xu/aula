import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { stringify } from 'smol-toml';
import { call } from '../../src/cli/client.ts';
import { installation } from './fixture.ts';

test('agent names resolve once and saved definitions outlive changed defaults', async (t) => {
  const f = installation(t);
  const stop = await f.start();
  const created = f.cli(
    '--json',
    'create',
    'review',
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
  assert.equal(f.cli('create', 'review', '--backend', 'codex').status, 1);
  assert.equal(f.cli('create', 'bad', '--backend', 'pi').status, 1);
  f.configure('next');
  const second = JSON.parse(f.cli('--json', 'create', agent.id, '--backend', 'codex').stdout);
  assert.equal(second.model, 'test-model');
  assert.notEqual(second.id, agent.id);
  assert.equal(JSON.parse(f.cli('--json', 'inspect', agent.id).stdout).id, second.id);
  await stop();
  const end = await f.start();
  assert.deepEqual(JSON.parse(f.cli('--json', 'inspect', 'review').stdout), agent);
  assert.equal(
    JSON.parse(f.cli('--json', 'create', 'fresh', '--backend', 'codex').stdout).model,
    'next',
  );
  assert.equal(JSON.parse(f.cli('--json', 'list', '--all').stdout).length, 3);
  assert.equal(f.cli('inspect', 'missing').status, 1);
  await end();
});

test('recovery resumes creation with stable IDs and refuses a missing published binding', async (t) => {
  const f = installation(t);
  const stop = await f.start();
  const original = JSON.parse(f.cli('--json', 'create', 'a', '--backend', 'codex').stdout);
  await stop();
  const db = new DatabaseSync(f.paths.database);
  db.exec("UPDATE agents SET stage='creating', actor_id=NULL; DELETE FROM bindings");
  db.close();
  const restart = await f.start();
  const after = JSON.parse(f.cli('--json', 'inspect', 'a').stdout);
  assert.equal(after.id, original.id);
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
  const create = () => call(f.paths.home, '/agents', 'POST', { name: 'review', backend: 'codex' });
  const results = await Promise.allSettled([create(), create()]);
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal(JSON.parse(f.cli('--json', 'list', '--all').stdout).length, 1);
  await stop();
});

test('inspect keeps other backend references private', async (t) => {
  const f = installation(t);
  writeFileSync(
    f.paths.file,
    stringify({ backends: { pi: { model: 'test-model', workspace: f.paths.home } } }),
  );
  const stop = await f.start();
  assert.equal(f.cli('create', 'review', '--backend', 'pi').status, 0);
  await stop();
  const db = new DatabaseSync(f.paths.database);
  db.exec("UPDATE bindings SET reference='private-session.jsonl'");
  db.close();
  const close = await f.start();
  const result = f.cli('--json', 'inspect', 'review');
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.stdout, /private-session|backendSessionId/);
  await close();
});
