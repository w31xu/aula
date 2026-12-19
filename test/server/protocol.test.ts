import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { call } from '../../src/cli/client.ts';
import { installation } from './fixture.ts';

test('all command levels have offline help with defaults and options', () => {
  const commands = [
    '',
    'create',
    'link',
    'unlink',
    'list',
    'inspect',
    'stop',
    'start',
    'reset',
    'remove',
    'send',
    'show',
    'doctor',
    'doctor configs',
    'doctor held',
    'doctor resolve',
  ];
  for (const command of commands) {
    const help = (flag: string) =>
      spawnSync(
        process.execPath,
        ['src/cli/main.ts', ...command.split(' '), flag].filter(Boolean),
        { encoding: 'utf8' },
      );
    const empty = help('');
    assert.equal(empty.status, 0, command);
    assert.equal(empty.stderr, '');
    assert.match(empty.stdout, /Usage: aula/);
    assert.equal(help('-h').stdout, empty.stdout);
    assert.equal(help('--help').stdout, empty.stdout);
    if (command === 'doctor configs') {
      assert.match(empty.stdout, /--check.*default installation/u);
      assert.match(empty.stdout, /--home PATH.*another installation/u);
    }
    if (command === 'send') {
      assert.match(empty.stdout, /operators.*bots only/iu);
      assert.match(empty.stdout, /other bots.*linked workers/u);
    }
    if (command === 'show') {
      assert.match(empty.stdout, /default: 10/);
    }
  }
});

test('invalid commands and incomplete decisions are rejected offline', (t) => {
  const f = installation(t);
  for (const args of [
    ['list', 'extra'],
    ['list', '--bots', '--workers'],
    ['list', '--all', '--bot', 'alice'],
    ['list', '--bot', ''],
    ['doctor', 'held', '--agent', 'name', '--all'],
    ['doctor', 'resolve', 'id', 'retry'],
    ['doctor', 'resolve', 'id', 'retry', '--revision', '1.5'],
    ['show', '--limit', '1'],
    ['send', 'name'],
    ['reset', 'a', 'b'],
    ['start', '--all'],
    ['create', 'name'],
    ['link', 'worker'],
    ['unlink', 'worker', '--to', 'alice'],
  ]) {
    const result = f.cli(...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Usage:/);
  }
});

test('invalid and oversized bodies leave the listener healthy', async (t) => {
  const f = installation(t);
  const stop = await f.start();
  const post = (body: unknown) => call(f.paths.home, '/requests', 'POST', body);
  await assert.rejects(post([]), /Expected object/);
  await assert.rejects(post({ content: 'x'.repeat(530000) }), /too large/);
  assert.deepEqual(await call(f.paths.home, '/agents'), []);
  await stop();
});
