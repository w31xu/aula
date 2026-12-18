import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

function run(level?: string, ...args: string[]) {
  const env = { ...process.env };
  if (level === undefined) {
    delete env.LOG_LEVEL;
  } else {
    env.LOG_LEVEL = level;
  }
  return spawnSync(process.execPath, ['src/main.ts', ...args], { encoding: 'utf8', env });
}

test('logs a JSON greeting by default', () => {
  const result = run();
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), { level: 'info', message: 'Hello, Aula!' });
});

test('escapes names in structured output', () => {
  const result = run('info', '"A"');
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), { level: 'info', message: 'Hello, "A"!' });
});

test('silent mode suppresses the greeting', () => {
  const result = run('silent');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
});

test('rejects unknown log levels without printing the value', () => {
  const result = run('invalid');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.deepEqual(JSON.parse(result.stderr), {
    level: 'error',
    message: 'LOG_LEVEL must be info or silent',
  });
});
