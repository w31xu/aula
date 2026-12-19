import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';

function checkExample() {
  const home = mkdtempSync(join(tmpdir(), 'aula-example-'));
  try {
    const example = readFileSync('config.example.toml', 'utf8');
    const file = join(home, 'config.toml');
    writeFileSync(file, example.replaceAll('"/path/to/workspace"', JSON.stringify(home)));
    const { values, sources } = loadConfig(home);
    assert.deepEqual(Object.keys(values.backends).sort(), ['agy', 'codex', 'pi']);
    for (const [path, source] of Object.entries(sources)) {
      assert.equal(source, 'file', `Missing example setting: ${path}`);
      for (const key of path.split('.')) {
        assert.match(key, /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u);
        assert.doesNotMatch(key, /(?:^|_)(?:min|max)_/u);
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
checkExample();
