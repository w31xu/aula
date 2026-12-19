import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'smol-toml';
import { test } from 'vitest';

function run(...args: string[]) {
  return spawnSync(process.execPath, ['src/cli/main.ts', ...args], { encoding: 'utf8' });
}

test('checks configuration offline without creating a socket or database', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'aula-doctor-'));
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'config.toml');
  const backends = { pi: { model: 'test-model' } };
  writeFileSync(file, stringify({ backends }));
  const result = run('doctor', 'configs', '--home', home, '--json');
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.equal(config.sources['backends.pi.permissions'], 'default');
  assert.deepEqual(config.values, {
    backends: { pi: { ...backends.pi, permissions: 'restricted' } },
    concurrency: 1,
    handlerTimeoutMs: 1800000,
  });
  assert.equal(config.sources['runtime.concurrency'], 'default');
  assert.equal(config.sources['backends.pi.model'], 'file');
  assert.deepEqual(readdirSync(home), ['config.toml']);
});

test('reports invalid settings without printing supplied values', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'aula-invalid-'));
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'config.toml'), 'runtime.concurrency = "private text"');
  const result = run('doctor', 'configs', '--home', home);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /config\.toml/);
  assert.doesNotMatch(result.stderr, /private text/);
  assert.equal(result.stdout, '');
  writeFileSync(
    join(home, 'config.toml'),
    '[backends.pi]\nmodel="test"\npermissions="private text"',
  );
  const invalid = run('doctor', 'configs', '--home', home);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /backends.pi.permissions.*restricted, bash, full/u);
  assert.doesNotMatch(invalid.stderr, /private text|workspace-write/u);
});

test('rejects unexpected doctor arguments without echoing them', () => {
  const result = run('doctor', 'private text');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage: aula doctor/);
  assert.doesNotMatch(result.stderr, /private text/);
  assert.equal(result.stdout, '');
});

for (const ARGS of [[], ['doctor'], ['doctor', 'configs'], ['doctor', 'backends']]) {
  const COMMAND = ['aula', ...ARGS].join(' ');
  test(`${COMMAND} shows the same help by default and with either help flag`, () => {
    const result = run(...ARGS);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.ok(result.stdout.startsWith(`Usage: ${COMMAND} `));
    assert.match(result.stdout, /-h, --help/);
    for (const flag of ['-h', '--help']) {
      const help = run(...ARGS, flag);
      assert.equal(help.status, 0);
      assert.equal(help.stdout, result.stdout);
      assert.equal(help.stderr, '');
    }
  });
}

test('command options stay scoped even when requesting help', () => {
  for (const [command, allowed, invalid] of [
    ['send', '--id=sample', '--limit=1'],
    ['show', '--limit=1', '--id=sample'],
    ['list', '--bot=alice', '--agent=alice'],
    ['doctor held', '--agent=alice', '--bot=alice'],
    ['doctor resolve', '--revision=1', '--check'],
    ['doctor configs', '--check', '--revision=1'],
  ] as const) {
    const args = command.split(' ');
    const help = run(...args, allowed, '-h');
    assert.equal(help.status, 0, help.stderr);
    const rejected = run(...args, invalid, '-h');
    assert.equal(rejected.status, 2);
    assert.equal(rejected.stdout, '');
    assert.ok(rejected.stderr.endsWith(help.stdout));
  }
});

test('send help distinguishes operator requests from bot operations', () => {
  const help = run('send', '--help').stdout;
  assert.match(help, /request ID used by show/u);
  assert.match(help, /operation key scoped to the current input/u);
  assert.match(help, /inReplyTo/u);
});

test('create help lists supported backends without reading the installation', () => {
  const result = run('create', '--home=/missing', '--help');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\bcodex\b/u);
  assert.match(result.stdout, /\bpi\b/u);
  assert.match(result.stdout, /\bagy\b/u);
});

test('help skips configuration checks even when a home is supplied', () => {
  const result = run('doctor', 'configs', '--check', '--home=/missing', '-h');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--check/);
  assert.match(result.stdout, /--home/);
});

test('option errors show help for the recognized command without guessing from option values', () => {
  for (const [args, command] of [
    [['show', 'job', '--unknown'], ['show']],
    [['--json', 'list', '--foo'], ['list']],
    [
      ['--home', 'list', 'doctor', 'held', '--unknown'],
      ['doctor', 'held'],
    ],
    [
      ['doctor', 'configs', '--home'],
      ['doctor', 'configs'],
    ],
    [['doctor', 'missing', '--unknown'], ['doctor']],
    [['--home', 'list', '--unknown'], []],
    [['missing', 'show', '--unknown'], []],
  ] as const) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `Invalid arguments.\n${run(...command, '--help').stdout}`);
  }
});

test('rejects invalid options and operands with a usage error', () => {
  for (const args of [['-c'], ['--unknown'], ['--home'], ['--home='], ['--', '--help']]) {
    const result = run('doctor', 'configs', ...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Usage:/);
  }
});

function checkDefault(user: string) {
  return spawnSync(
    process.execPath,
    ['src/cli/main.ts', 'doctor', 'configs', '--check', '--json'],
    {
      encoding: 'utf8',
      env: {
        // biome-ignore lint/style/useNamingConvention: Node uses HOME to locate the user directory.
        HOME: user,
      },
    },
  );
}

test('--check reads the default installation and reports explicit defaults', (t) => {
  const user = mkdtempSync(join(tmpdir(), 'aula-user-'));
  t.onTestFinished(() => rmSync(user, { recursive: true, force: true }));
  const home = join(user, '.aula');
  mkdirSync(home);
  const backends = { agy: { model: 'example' } };
  writeFileSync(join(home, 'config.toml'), stringify({ backends, runtime: { concurrency: 1 } }));
  const result = checkDefault(user);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.paths.home, home);
  assert.equal(report.sources['runtime.concurrency'], 'file');
  assert.equal(report.sources['backends.agy.model'], 'file');
  assert.deepEqual(readdirSync(home), ['config.toml']);
});

test('--check rejects missing and malformed files in the default installation', (t) => {
  const user = mkdtempSync(join(tmpdir(), 'aula-user-'));
  t.onTestFinished(() => rmSync(user, { recursive: true, force: true }));
  const home = join(user, '.aula');
  const missing = checkDefault(user);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /Cannot read configuration/);
  assert.deepEqual(readdirSync(user), []);
  mkdirSync(home);
  writeFileSync(join(home, 'config.toml'), 'private text');
  const malformed = checkDefault(user);
  assert.equal(malformed.status, 1);
  assert.equal(malformed.stdout, '');
  assert.match(malformed.stderr, /Invalid TOML/);
  assert.doesNotMatch(malformed.stderr, /private text/);
});

test('doctor checks executable access without running the provider', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aula-doctor-'));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home);
  writeFileSync(join(home, 'config.toml'), stringify({ backends: { codex: { model: 'test' } } }));
  const env = { ...process.env };
  env.PATH = root;
  const check = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ['src/cli/main.ts', 'doctor', 'backends', '--home', home, '--check', ...args],
      {
        env,
        encoding: 'utf8',
      },
    );
  const command = join(root, 'codex');
  writeFileSync(command, '#!/bin/sh\nexit 1\n', { mode: 0o600 });
  const missing = check('--json');
  assert.equal(missing.status, 1);
  assert.deepEqual(JSON.parse(missing.stdout), { codex: false });
  chmodSync(command, 0o700);
  assert.match(check().stdout, /codex +available/);
  assert.deepEqual(readdirSync(home), ['config.toml']);
});
