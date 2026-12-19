import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgyBackend } from '../../src/agent/backends/agy.ts';
import { createCodexBackend } from '../../src/agent/backends/codex.ts';
import { createPiBackend } from '../../src/agent/backends/pi.ts';
import { fixture } from './fixture.ts';

test('tools and sandbox flags follow the permission mode on new and resumed turns', async (t) => {
  const pi = fixture(t);
  const agy = fixture(t);
  const codex = fixture(t);
  for (const permissions of ['restricted', 'full'] as const) {
    await createPiBackend({ ...pi.options, permissions }).run(pi.input());
    await createAgyBackend({ ...agy.options, permissions }).run(agy.input());
    await createCodexBackend({ ...codex.options, permissions }).run(codex.input());
  }
  await createPiBackend({ ...pi.options, permissions: 'bash' }).run(pi.input());
  const flags = (workspace: string) =>
    readFileSync(join(workspace, 'tool-flags'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  assert.deepEqual(flags(pi.options.workspace), [['--no-tools'], [], ['--tools', 'bash']]);
  assert.deepEqual(flags(agy.options.workspace), [
    ['--sandbox'],
    ['--dangerously-skip-permissions'],
  ]);
  assert.equal(
    readFileSync(join(codex.options.workspace, 'sandbox-mode'), 'utf8'),
    'read-only\ndanger-full-access\n',
  );
});
