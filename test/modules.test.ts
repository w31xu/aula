import assert from 'node:assert/strict';
import { test } from 'vitest';
import { checkModule } from '../scripts/check-modules.ts';

test('module boundaries apply to type imports, re-exports and literal dynamic imports', () => {
  const source = `
   import type { AgentBackend } from '../../agent/types.ts';
   export * from '../../server/routes.ts';
   export * as cliApi from '../../cli/client.ts';
   type Config = import('../../config.ts').ConfigError;
   const cli = import('../../cli/main.ts');
   import '../../agent/../config.ts';
   // import '../../server/ignored.ts';
   import type {Message} from '../types.ts';
   import {logFailure} from '../../log.ts';
 `;
  const errors = checkModule('src/actor/storage/inbox.ts', source);
  assert.equal(errors.length, 6);
  assert.match(errors[0] ?? '', /src\/actor\/storage\/inbox.ts:2.*agent\/types.ts/);
});

test('keep CLI, server and agent dependencies pointing in the intended direction', () => {
  for (const [file, path] of [
    ['cli/client.ts', '../server/http.ts'],
    ['cli/main.ts', '../actor/runtime.ts'],
    ['cli/client.ts', '../agent/types.ts'],
    ['cli/output.ts', 'node:sqlite'],
    ['cli/main.ts', './client.js'],
    ['actor/runtime.ts', '/tmp/agent.ts'],
    ['agent/behavior.ts', 'file:///tmp/server.ts'],
    ['protocol.ts', './server/http.ts'],
    ['config.ts', 'node:sqlite'],
    ['log.ts', './config.ts'],
    ['extra/index.ts', '../config.ts'],
    ['agent/bindings.ts', '../actor/storage/database.ts'],
    ['agent/backends/pi.ts', '../../server/routes.ts'],
    ['agent/behavior.ts', '../cli/main.ts'],
    ['server/http.ts', '../cli/client.ts'],
    ['actor/types.ts', '../protocol.ts'],
    ['actor/runtime.ts', '../../test/actor/runtime.test.ts'],
  ] as const) {
    assert.equal(checkModule(`src/${file}`, `import '${path}';`).length, 1, `${file} -> ${path}`);
  }
  for (const [file, path] of [
    ['cli/client.ts', '../protocol.ts'],
    ['cli/main.ts', './turn.ts'],
    ['actor/storage/inbox.ts', 'node:sqlite'],
    ['agent/behavior.ts', '../actor/types.ts'],
    ['server/registry.ts', '../agent/backends/pi.ts'],
    ['main.ts', './server/server.ts'],
  ] as const) {
    assert.deepEqual(checkModule(`src/${file}`, `import '${path}';`), [], `${file} -> ${path}`);
  }
});

test('the protocol only references local modules through types', () => {
  const file = 'src/protocol.ts';
  const types = `
    import type { Message } from './actor/types.ts';
    export type { Message } from './actor/types.ts';
    type Runtime = typeof import('./actor/runtime.ts');
  `;
  assert.deepEqual(checkModule(file, types), []);
  const values = `
    import { createRuntime } from './actor/runtime.ts';
    export * from './config.ts';
    const runtime = import('./actor/runtime.ts');
  `;
  assert.equal(checkModule(file, values).length, 3);
});

test('module constants and function-local state are allowed, shared mutable bindings are rejected', () => {
  const errors = checkModule(
    'src/server/example.ts',
    `
    const LIMIT = 10;
    export let active = 0;
    var cache = new Map();
    function createCounter() {
      let count = 0;
      return () => ++count;
    }
  `,
  );
  assert.equal(errors.length, 2);
  assert.match(errors[0] ?? '', /example\.ts:3.*module scope/u);
  assert.match(errors[1] ?? '', /example\.ts:4.*module scope/u);
});
