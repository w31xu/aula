import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { type TestContext, test } from 'vitest';
import { createRuntime } from '../../src/actor/runtime.ts';
import type { Message } from '../../src/actor/types.ts';
import { createAgentBehavior } from '../../src/agent/behavior.ts';
import type { AgentBackend, RunInput, RunResult } from '../../src/agent/types.ts';

function setup(t: TestContext, run: AgentBackend['run']) {
  const dir = mkdtempSync(join(tmpdir(), 'aula-agent-'));
  const replies: Message[] = [];
  const runtime = createRuntime({
    database: join(dir, 'runtime.db'),
    behaviors: {
      reviewer: createAgentBehavior({ instructions: 'Review changes.', backend: { run } }),
      caller: () => async (message) => {
        if (message.sender === null) {
          return { receiver: { id: message.content }, content: 'Check this.' };
        }
        replies.push(message);
        return;
      },
    },
  });
  t.onTestFinished(async () => {
    await runtime.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const reviewer = runtime.spawn('agent', 'reviewer');
  return { runtime, reviewer, replies };
}

test('runs after claim and routes a correlated reply through the calling actor', async (t) => {
  const calls: RunInput[] = [];
  const { runtime, reviewer, replies } = setup(t, async (call) => {
    calls.push(call);
    return { type: 'reply', content: 'Looks good.' };
  });
  const caller = runtime.spawn('caller', 'caller');
  const request = runtime.send('request', { receiver: caller, content: reviewer.id });
  assert.equal(calls.length, 0);
  await tick();
  await tick();
  await tick();
  const [input] = calls;
  assert.ok(input);
  assert.equal(input.agentId, reviewer.id);
  assert.equal(input.instructions, 'Review changes.');
  assert.ok(input.signal instanceof AbortSignal);
  assert.equal(input.message.causationId, request.id);
  assert.equal(input.message.content, 'Check this.');
  assert.deepEqual(input.message.sender, caller);
  const [reply] = replies;
  assert.ok(reply);
  assert.equal(reply.content, 'Looks good.');
  assert.equal(reply.inReplyTo, input.message.id);
  assert.equal(reply.causationId, input.message.id);
  assert.deepEqual(reply.sender, reviewer);
  assert.deepEqual(reply.receiver, caller);
});

test('only explicit silence completes a direct request without a reply', async (t) => {
  const { runtime, reviewer } = setup(t, async () => ({ type: 'silent' }));
  runtime.send('check', { receiver: reviewer, content: 'Check.' });
  await tick();
  assert.equal(runtime.request('check')?.status, 'completed');
  assert.equal(runtime.request('check')?.reply, null);
  assert.equal(runtime.inspect(reviewer.id).occupancy, 0);
});

test('holds failures and preserves input identity across explicit retry', async (t) => {
  const ids: string[] = [];
  const { runtime, reviewer } = setup(t, async (input) => {
    ids.push(input.message.id);
    if (ids.length === 1) {
      throw new Error('Unknown outcome');
    }
    return { type: 'silent' };
  });
  const { id } = runtime.send('run', { receiver: reviewer, content: 'Check.' });
  await tick();
  const [held] = runtime.listUnresolved();
  assert.ok(held);
  runtime.resolve(id, held.revision, 'retry');
  await tick();
  assert.deepEqual(ids, [id, id]);
  assert.equal(runtime.inspect(reviewer.id).occupancy, 0);
});

test('reapplying a rejected reply never invokes the backend twice', async (t) => {
  let calls = 0;
  const { runtime, reviewer, replies } = setup(t, async () => {
    calls++;
    return { type: 'reply', content: 'Report' };
  });
  const caller = runtime.spawn('caller', 'caller');
  runtime.send('request', { receiver: caller, content: reviewer.id });
  await tick();
  await runtime.stop(caller.id);
  await tick();
  const [held] = runtime.listUnresolved();
  assert.ok(held);
  assert.equal(held.status, 'prepared');
  runtime.start(caller.id);
  runtime.resolve(held.message.id, held.revision, 'reapply');
  await tick();
  assert.equal(replies[0]?.content, 'Report');
  assert.equal(calls, 1);
});

test('a direct request stores its reply with the original delivery', async (t) => {
  const { runtime, reviewer } = setup(t, async () => ({ type: 'reply', content: 'Report' }));
  const message = { receiver: reviewer, content: 'Check.' };
  assert.equal(runtime.request('request'), undefined);
  const receipt = runtime.send('request', message);
  assert.equal(runtime.request('request')?.status, 'pending');
  await tick();
  const request = runtime.request('request');
  assert.equal(request?.message.id, receipt.id);
  assert.equal(request?.message.sender, null);
  assert.equal(request?.status, 'completed');
  assert.equal(request?.reply, 'Report');
  assert.deepEqual(runtime.send('request', message), receipt);
  assert.equal(runtime.inspect(reviewer.id).occupancy, 0);
  assert.equal(runtime.inspect().length, 1);
});

for (const RESULT of [
  undefined,
  { type: 'other' },
  { type: 'reply', content: ' ' },
  { type: 'silent', content: 'oops' },
]) {
  test(`holds malformed result ${JSON.stringify(RESULT)}`, async (t) => {
    const { runtime, reviewer } = setup(t, async () => RESULT as RunResult);
    runtime.send('request', { receiver: reviewer, content: 'Check.' });
    await tick();
    assert.equal(runtime.listUnresolved()[0]?.status, 'processing');
  });
}

test('a worker returning defer is held for an invalid result', async (t) => {
  const { runtime, reviewer } = setup(t, async () => ({ type: 'defer' }));
  runtime.send('one', { receiver: reviewer, content: 'check' });
  await tick();
  await tick();
  assert.equal(runtime.inspect(reviewer.id).reason, 'handler_failure');
});
