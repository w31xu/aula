import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgyBackend } from '../../src/agent/backends/agy.ts';
import { fixture } from './fixture.ts';

test('Antigravity sets the model after loading and ignores replayed chunks', async (t) => {
  const f = fixture(t);
  const backend = createAgyBackend(f.options);
  assert.deepEqual(await backend.run(f.input()), { type: 'reply', content: 'OK' });
  assert.deepEqual(await backend.run(f.input('silent')), { type: 'silent' });
  assert.deepEqual(f.events(), [
    'initialize',
    'session/new',
    'session/set_model',
    'session/prompt',
    'initialize',
    'session/load',
    'session/set_model',
    'session/prompt',
  ]);
});

test('an end_turn quota warning fails instead of becoming a reply', async (t) => {
  const f = fixture(t);
  await assert.rejects(createAgyBackend(f.options).run(f.input('quota')), /Invalid backend JSON/);
});

test('Antigravity cancels the active session and rejects partial output', async (t) => {
  const f = fixture(t);
  const controller = new AbortController();
  const work = createAgyBackend(f.options).run(f.input('cancel', controller.signal));
  await f.waitFor('session/prompt');
  controller.abort();
  await assert.rejects(work, /Antigravity turn failed/);
  assert.ok(f.events().includes('session/cancel'));
});

test('Antigravity requires session loading before creating a conversation', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.options.workspace, 'no-load'), '');
  await assert.rejects(createAgyBackend(f.options).run(f.input()), /cannot load sessions/);
  assert.deepEqual(f.events(), ['initialize']);
});

test('Antigravity accepts a successful result racing with cancellation', async (t) => {
  const f = fixture(t);
  const controller = new AbortController();
  const work = createAgyBackend(f.options).run(f.input('late', controller.signal));
  await f.waitFor('session/prompt');
  controller.abort();
  assert.deepEqual(await work, { type: 'reply', content: 'OK' });
  assert.ok(f.events().includes('session/cancel'));
});
