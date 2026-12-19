import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';

test('the private checkout runs the CLI from source and reports its version offline', () => {
  const { bin, version, private: isPrivate } = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(isPrivate, true);
  assert.deepEqual(bin, { aula: './src/cli/main.ts' });
  for (const flag of ['--version', '-V']) {
    const result = spawnSync(process.execPath, ['src/cli/main.ts', flag], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${version}\n`);
  }
});
