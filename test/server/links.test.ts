import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call } from '../../src/cli/client.ts';
import { installation } from './fixture.ts';

test('links are exclusive, persistent and independent of names and sessions', async (t) => {
  const f = installation(t);
  const stop = await f.start();
  const create = (name: string, ...opts: string[]) =>
    JSON.parse(f.cli('--json', 'create', name, '--backend', 'codex', '--role', ...opts).stdout);
  const a = create('a', 'bot');
  const b = create('b', 'bot');
  const w = create('w', 'worker', '--workspace', '.', '--bot', 'a');
  assert.equal(w.bot, 'a');
  const inspect = (name: string) => JSON.parse(f.cli('--json', 'inspect', name).stdout);
  assert.deepEqual(inspect('a').workers, ['w']);
  assert.equal(f.cli('link', 'w', '--to', 'b').status, 1);
  assert.equal(f.cli('link', 'a', '--to', 'b').status, 1);
  assert.equal(f.cli('unlink', 'a').status, 1);
  assert.equal(f.cli('unlink', 'w').status, 0);
  assert.equal(f.cli('link', 'w', '--to', 'w').status, 1);
  const link = (botId: string) => call(f.paths.home, `/agents/${w.id}/link`, 'POST', { botId });
  const results = await Promise.allSettled([link(a.id), link(b.id)]);
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
  const current = inspect('w');
  assert.equal(current.bot, results[0]?.status === 'fulfilled' ? 'a' : 'b');
  await stop();
  const close = await f.start();
  assert.deepEqual(inspect('w'), current);
  assert.equal(f.cli('remove', current.bot).status, 0);
  assert.deepEqual(create(current.bot, 'bot').workers, []);
  assert.equal(inspect('w').bot, null);
  assert.match(f.cli('link', 'w', '--to', 'b').stdout, /Bot\s+b/);
  assert.equal(inspect('w').sessionId, w.sessionId);
  await close();
});

test('create rejects invalid bot links before name lookup', async (t) => {
  const f = installation(t);
  const create = (role: string, bot: string) =>
    f.cli('create', 'x', '--backend', 'codex', '--role', role, '--bot', bot);
  assert.equal(create('worker', '').status, 2);
  assert.equal(create('bot', 'unknown').status, 2);
  const stop = await f.start();
  const invalid = f.cli('create', 'x', '--backend', 'codex', '--role', 'bot', '--workspace', '.');
  assert.match(invalid.stderr, /workspace.*automatically/);
  await stop();
});
