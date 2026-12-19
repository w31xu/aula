import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, vi } from 'vitest';
import { createRuntime } from '../../src/actor/runtime.ts';
import { createAgyBackend } from '../../src/agent/backends/agy.ts';
import { createPiBackend } from '../../src/agent/backends/pi.ts';
import { createAgentBehavior } from '../../src/agent/behavior.ts';
import { fixture } from './fixture.ts';

function assertExited(workspace: string, count: number) {
  const children = readFileSync(join(workspace, 'children'), 'utf8').trim().split('\n');
  assert.equal(children.length, count);
  for (const pid of children) {
    assert.throws(() => process.kill(Number(pid), 0), { code: 'ESRCH' });
  }
}

for (const [NAME, CREATE, PROMPT, CANCEL] of [
  ['Pi', createPiBackend, 'prompt', 'abort'],
  ['Antigravity', createAgyBackend, 'session/prompt', 'session/cancel'],
] as const) {
  test(`${NAME} holds interrupted turns and accepts confirmed late results`, {
    timeout: 15000,
  }, async (t) => {
    const f = fixture(t);
    const backend = CREATE(f.options);
    let changed = Promise.withResolvers<void>();
    const runtime = createRuntime({
      database: join(f.options.workspace, 'actors.db'),
      handlerTimeoutMs: 1500,
      behaviors: { agent: createAgentBehavior({ backend, instructions: 'Review changes.' }) },
      onChange: () => {
        if (
          runtime.listUnresolved().length > 0 ||
          runtime.request('hello')?.status === 'completed'
        ) {
          changed.resolve();
        }
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    t.onTestFinished(() => {
      vi.useRealTimers();
      return runtime.shutdown();
    });
    const receiver = runtime.spawn('review', 'agent');
    f.options.bindings.provision(receiver.id);
    for (const content of ['exit', 'cancel', 'late', 'hello']) {
      runtime.send(content, { receiver, content });
    }
    for (const [content, reason] of [
      ['exit', 'handler_failure'],
      ['cancel', 'handler_timeout'],
    ] as const) {
      if (content === 'cancel') {
        await f.waitFor(PROMPT, 2);
        vi.advanceTimersByTime(1500);
      }
      await changed.promise;
      changed = Promise.withResolvers<void>();
      const [held] = runtime.listUnresolved();
      assert.ok(held);
      assert.equal(held.message.content, content);
      assert.equal(held.reason, reason);
      assert.equal(runtime.request(content)?.reply, null);
      runtime.resolve(held.message.id, held.revision, 'discard');
    }
    await f.waitFor(PROMPT, 3);
    vi.advanceTimersByTime(1500);
    await changed.promise;
    assert.equal(runtime.request('late')?.reply, 'OK');
    assert.equal(runtime.request('hello')?.reply, 'OK');
    assertExited(f.options.workspace, 4);
    assert.equal(runtime.inspect(receiver.id).occupancy, 0);
    assert.equal(f.events().filter((event) => event === PROMPT).length, 4);
    assert.equal(f.events().filter((event) => event === CANCEL).length, 2);
  });

  test(`${NAME} kills an unresponsive process and resumes the session`, {
    timeout: 15000,
  }, async (t) => {
    const f = fixture(t);
    const backend = CREATE(f.options);
    writeFileSync(join(f.options.workspace, 'unresponsive'), '');
    const controller = new AbortController();
    const interrupted = assert.rejects(
      backend.run(f.input('cancel', controller.signal)),
      /Backend exited before completion/,
    );
    await f.waitFor(PROMPT);
    controller.abort();
    await interrupted;
    assert.ok(f.events().includes(CANCEL));
    assertExited(f.options.workspace, 1);
    const binding = f.options.bindings.read('a');
    assert.ok(binding.reference);
    assert.deepEqual(await backend.run(f.input()), { type: 'reply', content: 'OK' });
    assert.deepEqual(f.options.bindings.read('a'), binding);
    assertExited(f.options.workspace, 2);
    assert.ok(f.events().includes('SIGTERM'));
    assert.ok(!f.events().includes('watchdog'));
  });
}
