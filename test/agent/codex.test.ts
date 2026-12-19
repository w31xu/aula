import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'vitest';
import { createCodexBackend } from '../../src/agent/backends/codex.ts';
import { fixture } from './fixture.ts';

test('Codex resumes one thread and uses only the active turn', async (t) => {
  const f = fixture(t);
  const backend = createCodexBackend(f.options);
  assert.deepEqual(await backend.run(f.input()), { type: 'reply', content: 'OK' });
  assert.equal(f.options.bindings.read('a').reference, 'thread-a');
  assert.deepEqual(await backend.run(f.input('silent')), { type: 'silent' });
  assert.deepEqual(
    f.events().filter((x) => x.startsWith('thread/')),
    ['thread/start', 'thread/resume'],
  );
});

test('Codex keeps an early answer across unrelated completions and commentary', async (t) => {
  const f = fixture(t);
  const result = await createCodexBackend(f.options).run(f.input('early-answer'));
  assert.deepEqual(result, { type: 'reply', content: 'early' });
});

test('Codex retries a transient writer conflict before submitting exactly one prompt', async (t) => {
  const f = fixture(t);
  f.options.bindings.bind(f.options.bindings.read('a'), 'thread-a');
  writeFileSync(join(f.options.workspace, 'writer'), 'once');
  assert.deepEqual(await createCodexBackend(f.options).run(f.input()), {
    type: 'reply',
    content: 'OK',
  });
  assert.deepEqual(f.events(), [
    'initialize',
    'initialized',
    'thread/resume',
    'thread/resume',
    'turn/start',
  ]);
});

test('cancelling a busy Codex resume prevents another request', async (t) => {
  const f = fixture(t);
  f.options.bindings.bind(f.options.bindings.read('a'), 'thread-a');
  writeFileSync(join(f.options.workspace, 'writer'), '');
  const controller = new AbortController();
  const failure = assert.rejects(
    createCodexBackend(f.options).run(f.input('hello', controller.signal)),
    { name: 'AbortError' },
  );
  await f.waitFor('thread/resume');
  controller.abort();
  await failure;
  assert.deepEqual(f.events(), ['initialize', 'initialized', 'thread/resume']);
});

test('an unavailable Codex thread never falls back to thread/start', async (t) => {
  const f = fixture(t);
  f.options.bindings.bind(f.options.bindings.read('a'), 'missing');
  await assert.rejects(createCodexBackend(f.options).run(f.input()));
  assert.deepEqual(f.events(), ['initialize', 'initialized', 'thread/resume']);
});

for (const CASE of ['cancel', 'late']) {
  test(`Codex interruption: ${CASE}`, async (t) => {
    const f = fixture(t);
    const controller = new AbortController();
    const run = createCodexBackend(f.options).run(f.input(CASE, controller.signal));
    await f.waitFor('turn/start');
    controller.abort();
    if (CASE === 'cancel') {
      await assert.rejects(run);
    } else {
      assert.deepEqual(await run, { type: 'silent' });
    }
    assert.ok(f.events().includes('turn/interrupt'));
  });
}

test('aborted calls never start a process', async (t) => {
  const f = fixture(t);
  await assert.rejects(createCodexBackend(f.options).run(f.input('hello', AbortSignal.abort())));
  assert.deepEqual(f.events(), []);
});

test('a missing executable rejects without leaking a child', async (t) => {
  const f = fixture(t);
  const backend = createCodexBackend({
    ...f.options,
    executable: `${f.options.executable}-missing`,
  });
  await assert.rejects(backend.run(f.input()), /exited/);
});

test('an exit after prompt submission never resends the prompt', async (t) => {
  const f = fixture(t);
  const backend = createCodexBackend(f.options);
  await assert.rejects(backend.run(f.input('exit')), /exited/);
  assert.equal(f.events().filter((event) => event === 'turn/start').length, 1);
});
