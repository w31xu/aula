import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

function run(...args: string[]) {
  return spawnSync(process.execPath, ['src/main.ts', ...args], { encoding: 'utf8' });
}

test('logs a JSON greeting by default', () => {
  const result = run();
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), { level: 'info', message: 'Hello, Aula!' });
});

test('escapes names in structured output', () => {
  const result = run('"A"');
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), { level: 'info', message: 'Hello, "A"!' });
});
