import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { createPiBackend } from '../../src/agent/backends/pi.ts';
import { fixture } from './fixture.ts';

test('Pi checks the saved file and ID and never recreates lost history', async (t) => {
  const f = fixture(t);
  const backend = createPiBackend({
    ...f.options,
    provider: 'test',
  });
  assert.deepEqual(await backend.run(f.input()), { type: 'reply', content: 'OK' });
  assert.deepEqual(await backend.run(f.input('silent')), { type: 'silent' });
  const file = f.options.bindings.read('a').reference;
  assert.ok(file);
  unlinkSync(file);
  await assert.rejects(backend.run(f.input()), /session file/);
  assert.equal(f.events().filter((event) => event === 'prompt').length, 2);
});

test('Pi rejects a different session and a failed turn carrying stale text', async (t) => {
  const f = fixture(t);
  const backend = createPiBackend(f.options);
  await assert.rejects(backend.run(f.input('error')), /Pi turn/);
  const file = f.options.bindings.read('a').reference;
  assert.ok(file);
  writeFileSync(file, 'other');
  await assert.rejects(backend.run(f.input()), /session mismatch/);
  assert.equal(f.events().filter((event) => event === 'prompt').length, 1);
});

test('Pi aborts only the active prompt', async (t) => {
  const f = fixture(t);
  const backend = createPiBackend(f.options);
  const controller = new AbortController();
  const work = backend.run(f.input('cancel', controller.signal));
  await f.waitFor('prompt');
  controller.abort();
  await assert.rejects(work, /Pi turn/);
  assert.ok(f.events().includes('abort'));
});

test('Pi never accepts a prior answer when the new turn has no assistant event', async (t) => {
  const f = fixture(t);
  const backend = createPiBackend(f.options);
  assert.deepEqual(await backend.run(f.input()), { type: 'reply', content: 'OK' });
  await assert.rejects(backend.run(f.input('stale')), /Pi turn/);
});

test('Pi accepts a successful result racing with cancellation', async (t) => {
  const f = fixture(t);
  const controller = new AbortController();
  const work = createPiBackend(f.options).run(f.input('late', controller.signal));
  await f.waitFor('prompt');
  controller.abort();
  assert.deepEqual(await work, { type: 'reply', content: 'OK' });
  assert.ok(f.events().includes('abort'));
});
