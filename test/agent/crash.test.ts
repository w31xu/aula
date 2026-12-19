import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createPiBackend } from '../../src/agent/backends/pi.ts';
import { openAgentRuntime } from './crash-child.ts';
import { fixture } from './fixture.ts';

test('one backend keeps overlapping agents and cancellation independent', async (t) => {
  const f = fixture(t);
  const { bindings, workspace } = f.options;
  bindings.provision('b');
  const backend = createPiBackend(f.options);
  const controller = new AbortController();
  const first = backend.run(f.input('cancel', controller.signal));
  const pending = assert.rejects(first, /Pi turn/);
  await f.waitFor('prompt');
  const second = backend.run(f.input('paused', new AbortController().signal, 'b'));
  await f.waitFor('paused');
  const [a, b] = readFileSync(join(workspace, 'children'), 'utf8').trim().split('\n').map(Number);
  assert.ok(a && b);
  controller.abort();
  await pending;
  assert.throws(() => process.kill(a, 0), { code: 'ESRCH' });
  assert.equal(process.kill(b, 0), true);
  writeFileSync(join(workspace, 'release'), '');
  assert.deepEqual(await second, { type: 'reply', content: 'OK' });
  assert.throws(() => process.kill(b, 0), { code: 'ESRCH' });
  assert.notEqual(bindings.read('a').reference, bindings.read('b').reference);
  assert.deepEqual(await backend.run(f.input('silent', new AbortController().signal, 'b')), {
    type: 'silent',
  });
  assert.equal(f.events().filter((event) => event === 'abort').length, 1);
});

for (const POINT of ['bound', 'prompt', 'before-commit', 'reply', 'silent']) {
  test(`recover an agent after a crash at ${POINT}`, async (t) => {
    const f = fixture(t);
    const workspace = f.options.workspace;
    const child = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./crash-child.ts', import.meta.url)), workspace, POINT],
      { encoding: 'utf8', timeout: 10000 },
    );
    assert.ifError(child.error);
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.equal(child.stdout.trim(), POINT);
    const count = () => f.events().filter((event) => event === 'turn/start').length;
    assert.equal(count(), POINT === 'bound' ? 0 : 1);
    const { runtime, bindings, db } = openAgentRuntime(workspace);
    try {
      const agent = runtime.spawn('review', 'agent');
      assert.equal(bindings.read(agent.id).reference, 'thread-a');
      await tick();
      const request = runtime.request('request');
      assert.ok(request);
      if (POINT !== 'reply' && POINT !== 'silent') {
        const [held] = runtime.listUnresolved();
        assert.ok(held);
        assert.equal(held.status, 'processing');
        assert.equal(held.message.receiver.id, agent.id);
        assert.equal(request.reply, null);
        assert.equal(request.status, 'processing');
      } else {
        assert.equal(request.status, 'completed');
        assert.equal(request.reply, POINT === 'reply' ? 'OK' : null);
        assert.equal(runtime.inspect(agent.id).occupancy, 0);
      }
      assert.equal(count(), POINT === 'bound' ? 0 : 1);
      assert.equal(f.events().includes('thread/resume'), false);
      if (POINT === 'bound') {
        const [held] = runtime.listUnresolved();
        assert.ok(held);
        runtime.resolve(held.message.id, held.revision, 'retry');
        await f.waitFor('turn/start');
        await runtime.shutdown();
        assert.equal(count(), 1);
        assert.ok(f.events().includes('thread/resume'));
      }
    } finally {
      await runtime.shutdown();
      db.close();
    }
  });
}
