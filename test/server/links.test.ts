import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call } from '../../src/cli/client.ts';
import type { ListedAgent } from '../../src/protocol.ts';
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

test('worker creation explains the required workspace before contacting the server', (t) => {
  const f = installation(t);
  const args = ['create', 'review', '--role', 'worker', '--backend', 'codex'];
  for (const extra of [[], ['--bot', 'alice'], ['--workspace=']]) {
    const result = f.cli(...args, ...extra);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /--role worker .*--workspace PATH/);
    assert.match(result.stderr, /--workspace \./);
    assert.doesNotMatch(result.stderr, /absolute|Unknown bot|Server request failed/);
  }
});

test('create rejects invalid roles and worker-only options before name lookup', (t) => {
  const f = installation(t);
  for (const args of [
    ['worker', '--workspace', '.', '--bot', ''],
    ['unknown'],
    ['unknown', '--bot', 'unknown'],
    ['bot', '--bot', 'unknown'],
    ['bot', '--workspace', '.'],
    ['bot', '--instructions', 'private text'],
  ]) {
    const result = f.cli('create', 'x', '--backend', 'codex', '--role', ...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Usage: aula create/u);
    assert.doesNotMatch(result.stderr, /private text/u);
  }
});

test('list selects agents and current links without disclosing private settings', async (t) => {
  const f = installation(t);
  const stop = await f.start();
  const create = (role: string, name: string, ...args: string[]) => {
    const result = f.cli('create', name, '--backend', 'codex', '--role', role, ...args);
    assert.equal(result.status, 0, result.stderr);
  };
  const list = (...args: string[]) => {
    const result = f.cli('--json', 'list', ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as ListedAgent[];
  };
  create('bot', 'bob smith', '--description', 'Coordinate reviews');
  create('bot', 'alice');
  create(
    'worker',
    'reviewer',
    '--workspace',
    '.',
    '--instructions',
    'Private',
    '--bot',
    'bob smith',
    '--description',
    'Review code',
  );
  create('worker', 'free', '--workspace', '.');
  assert.equal(f.cli('stop', 'reviewer').status, 0);
  await stop();
  const close = await f.start();
  const bots = list('--bots');
  const workers = list('--workers');
  assert.deepEqual(
    bots.map((a) => a.name),
    ['alice', 'bob smith'],
  );
  assert.deepEqual(
    workers.map((a) => a.name),
    ['free', 'reviewer'],
  );
  assert.deepEqual(list('--all'), [...bots, ...workers]);
  assert.deepEqual(list('--bot', 'alice'), []);
  assert.deepEqual(list('--bot', 'bob smith'), [workers[1]]);
  assert.equal(workers[0]?.bot, null);
  assert.partialDeepStrictEqual(workers[1], {
    bot: 'bob smith',
    description: 'Review code',
    status: 'stopped',
  });
  assert.partialDeepStrictEqual(bots[1], { bot: null, description: 'Coordinate reviews' });
  assert.doesNotMatch(JSON.stringify(workers), /instructions|workspace|session|Private/i);
  const directory = f.cli('list', '--all').stdout;
  assert.match(directory, /NAME +ROLE +BOT +BACKEND +STATUS +DESCRIPTION/u);
  assert.match(directory, /reviewer +worker +"bob smith" +codex +stopped +Review code/u);
  assert.doesNotMatch(directory, /Private|REASON/);
  assert.match(f.cli('inspect', 'reviewer').stdout, /Description\s+Review code/);
  assert.match(f.cli('inspect', 'free').stdout, /Bot +unlinked/u);
  assert.match(f.cli('list', '--bot', 'unknown').stderr, /Unknown bot/);
  assert.match(f.cli('list', '--bot', 'free').stderr, /Expected a bot/);
  assert.equal(f.cli('unlink', 'reviewer').status, 0);
  assert.deepEqual(list('--bot', 'bob smith'), []);
  await assert.rejects(call(f.paths.home, '/agents?name=alice'), /query/i);
  await close();
});

test('name errors identify the failed lookup and suggest a scoped directory command', async (t) => {
  const f = installation(t);
  const stop = await f.start();
  const worker = ['--role', 'worker', '--backend', 'codex', '--workspace', '.'];
  assert.equal(f.cli('create', 'alice', '--role', 'bot', '--backend', 'codex').status, 0);
  assert.equal(f.cli('create', 'review', ...worker).status, 0);
  for (const [args, reason, selector] of [
    [['link', 'reveiw', '--to', 'alice'], 'Unknown worker: "reveiw"', '--workers'],
    [['link', 'review', '--to', 'alcie'], 'Unknown bot: "alcie"', '--bots'],
    [['link', 'alice', '--to', 'review'], 'Expected a worker, got bot "alice"', '--workers'],
    [['link', 'review', '--to', 'review'], 'Expected a bot, got worker "review"', '--bots'],
    [['create', 'other', ...worker, '--bot', 'alcie'], 'Unknown bot: "alcie"', '--bots'],
    [['list', '--bot', 'review'], 'Expected a bot, got worker "review"', '--bots'],
    [['inspect', 'miss\ning'], 'Unknown agent: "miss\\ning"', '--all'],
  ] as const) {
    const result = f.cli(...args, '--json');
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.includes(reason), result.stderr);
    assert.ok(
      result.stderr.includes(`aula --home=${f.paths.home} list ${selector}`),
      result.stderr,
    );
  }
  const agents: ListedAgent[] = JSON.parse(f.cli('list', '--all', '--json').stdout);
  assert.deepEqual(
    agents.map(({ name, bot }) => [name, bot]),
    [
      ['alice', null],
      ['review', null],
    ],
  );
  await stop();
});
