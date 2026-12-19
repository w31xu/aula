import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { join } from 'node:path';
import { test } from 'vitest';
import { createRuntime } from '../../src/actor/runtime.ts';
import { requests } from '../../src/server/requests.ts';
import { createWaiters } from '../../src/server/wait.ts';
import { installation } from './fixture.ts';

test('settled and disconnected waiters release subscriptions across repeated requests', {
  timeout: 3000,
}, async () => {
  const waiters = createWaiters();
  let reads = 0;
  for (const id of ['cancel', 'complete', 'fail']) {
    const controller = new AbortController();
    const message = { id, content: 'hello', sender: null, receiver: { id: 'bot' }, createdAt: 0 };
    const initialReads = reads;
    const result = waiters.wait(() => {
      reads++;
      if (reads > initialReads + 1 && id === 'fail') {
        throw new Error('Read failed');
      }
      return {
        requestId: id,
        message,
        status: reads > initialReads + 1 ? 'completed' : 'pending',
        reply: null,
      };
    }, controller.signal);
    if (id === 'cancel') {
      controller.abort();
      await assert.rejects(result, /Wait cancelled/);
    } else {
      waiters.notify();
      if (id === 'complete') {
        assert.equal((await result).status, 'completed');
      } else {
        await assert.rejects(result, /Read failed/);
      }
    }
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    const before = reads;
    waiters.notify();
    assert.equal(reads, before);
  }
});

for (const MODE of ['held', 'failed', 'stopped']) {
  test(`a deferred waiter reports the downstream agent when ${MODE}`, {
    timeout: 3000,
  }, async (t) => {
    const waiters = createWaiters();
    const runtime = createRuntime({
      database: join(installation(t).paths.home, 'test.db'),
      onChange: waiters.notify,
      behaviors: {
        bot: () => async (_, ctx) => {
          ctx.request('ask', { receiver: worker, content: 'work' });
          if (MODE === 'stopped') {
            await runtime.stop(worker.id);
          }
          return { type: 'defer' };
        },
        worker: () => {
          if (MODE === 'failed') {
            throw new Error('missing');
          }
          return async () => {
            throw new Error('held');
          };
        },
      },
    });
    t.onTestFinished(() => runtime.shutdown());
    const bot = runtime.spawn('bot', 'bot');
    const worker = runtime.spawn('worker', 'worker');
    runtime.send('req', { receiver: bot, content: 'input' });
    const route = requests(
      runtime,
      waiters,
      () => {},
      () => 'reviewer',
    );
    const command = {
      method: 'GET',
      url: new URL('http://localhost/requests/req?wait'),
      body: {},
      signal: new AbortController().signal,
    };
    const pending = route(command);
    const result = await pending;
    assert.ok('blocker' in result);
    assert.equal(result.blocker, worker.id);
    assert.equal(result.blockerName, 'reviewer');
    assert.equal(result.head.id, runtime.inspect(worker.id).head?.id);
    command.url.search = '';
    assert.deepEqual(route(command), result);
    if (MODE === 'held') {
      runtime.resolve(result.head.id, result.head.revision, 'retry');
      const resumed = route(command);
      assert.ok('status' in resumed);
      assert.equal(resumed.status, 'pending');
      command.url.search = '?wait';
      const retried = await route(command);
      assert.ok('head' in retried);
      assert.equal(retried.head.attempt, 2);
    }
  });
}

test('a draining turn still owns the reply while later inputs are blocked', async (t) => {
  const waiters = createWaiters();
  const live = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const runtime = createRuntime({
    database: join(installation(t).paths.home, 'test.db'),
    onChange: waiters.notify,
    behaviors: {
      bot: () => async () => {
        live.resolve();
        await release.promise;
        return { type: 'reply', content: 'done' };
      },
    },
  });
  t.onTestFinished(() => {
    release.resolve();
    return runtime.shutdown();
  });
  const receiver = runtime.spawn('b', 'bot');
  const route = requests(
    runtime,
    waiters,
    () => {},
    () => 'alice',
  );
  const read = (path: string) =>
    route({
      method: 'GET',
      url: new URL(`http://localhost/requests/${path}`),
      signal: new AbortController().signal,
      body: {},
    });
  runtime.send('first', { receiver, content: 'one' });
  runtime.send('next', { receiver, content: 'two' });
  await live.promise;
  const waiting = read('first?wait');
  const stopped = runtime.stop(receiver.id);
  const active = await read('first');
  assert.ok('status' in active);
  assert.equal(active.status, 'running');
  assert.deepEqual(active.runningAgents, ['alice']);
  const next = await read('next');
  assert.ok('blocker' in next);
  assert.equal(next.blockerName, 'alice');
  release.resolve();
  await stopped;
  const answer = await waiting;
  assert.ok('reply' in answer);
  assert.equal(answer.reply, 'done');
});

test('an executing sibling takes priority over a queued request', async (t) => {
  const live = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const runtime = createRuntime({
    database: join(installation(t).paths.home, 'test.db'),
    concurrency: 3,
    behaviors: {
      busy: () => async () => {
        await release.promise;
      },
      free: () => async () => {
        live.resolve();
        await release.promise;
      },
      bot: () => async (m, ctx) => {
        if (m.outcome) {
          return;
        }
        ctx.request('one', { receiver: busy, content: 'queued' });
        ctx.request('two', { receiver: free, content: 'running' });
        return { type: 'defer' };
      },
    },
  });
  t.onTestFinished(() => {
    release.resolve();
    return runtime.shutdown();
  });
  const busy = runtime.spawn('busy', 'busy');
  const free = runtime.spawn('free', 'free');
  const bot = runtime.spawn('bot', 'bot');
  runtime.send('prior', { receiver: busy, content: 'prior' });
  runtime.send('req', { receiver: bot, content: 'root' });
  await live.promise;
  const read = requests(
    runtime,
    createWaiters(),
    () => {},
    (id) => (id === free.id ? 'free' : 'busy'),
  );
  const result = await read({
    method: 'GET',
    url: new URL('http://localhost/requests/req'),
    signal: new AbortController().signal,
    body: {},
  });
  assert.ok('status' in result);
  assert.equal(result.status, 'running');
  assert.deepEqual(result.runningAgents, ['free']);
});

test('stopping a coordinator blocks its result only after downstream work finishes', {
  timeout: 3000,
}, async (t) => {
  const waiters = createWaiters();
  const live = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reviews = 0;
  const runtime = createRuntime({
    database: join(installation(t).paths.home, 'test.db'),
    concurrency: 1,
    onChange: waiters.notify,
    behaviors: {
      bot: () => async (message, ctx) => {
        if (message.outcome) {
          return { type: 'reply', content: message.content };
        }
        const receiver = ctx.self.id === alice.id ? bob : reviewer;
        ctx.request('ask', { receiver, content: 'review' });
        return { type: 'defer' };
      },
      worker: () => async () => {
        reviews++;
        live.resolve();
        await release.promise;
        return { type: 'reply', content: 'reviewed' };
      },
    },
  });
  t.onTestFinished(() => {
    release.resolve();
    return runtime.shutdown();
  });
  const alice = runtime.spawn('alice', 'bot');
  const bob = runtime.spawn('bob', 'bot');
  const reviewer = runtime.spawn('reviewer', 'worker');
  const route = requests(
    runtime,
    waiters,
    () => {},
    (id) => (id === bob.id ? 'bob' : 'reviewer'),
  );
  const read = (query = '') =>
    route({
      method: 'GET',
      url: new URL(`http://localhost/requests/req${query}`),
      signal: new AbortController().signal,
      body: {},
    });
  runtime.send('req', { receiver: alice, content: 'review' });
  await live.promise;
  const waiting = read('?wait');
  await runtime.stop(bob.id);
  const active = await read('?follow');
  assert.ok('cursor' in active);
  const following = read(`?follow=${active.cursor}`);
  assert.equal(active.status, 'running');
  assert.deepEqual(active.runningAgents, ['reviewer']);
  release.resolve();
  const blocked = await waiting;
  assert.ok('blockerName' in blocked);
  assert.equal('runningAgents' in blocked, false);
  assert.equal(blocked.blockerName, 'bob');
  assert.equal(blocked.reason, 'stopped');
  assert.equal(blocked.head.status, 'pending');
  assert.deepEqual(await following, blocked);
  assert.deepEqual(await read(), blocked);
  runtime.start(bob.id);
  const answer = await read('?wait');
  assert.ok('reply' in answer);
  assert.equal(answer.reply, 'reviewed');
  assert.equal('runningAgents' in answer, false);
  assert.equal(reviews, 1);
});

test('the original request tracks parallel turns before defer and during result handling', {
  timeout: 3000,
}, async (t) => {
  const writerStarted = Promise.withResolvers<void>();
  const editorStarted = Promise.withResolvers<void>();
  const answering = Promise.withResolvers<void>();
  const finishEditing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const waiters = createWaiters();
  const runtime = createRuntime({
    onChange: waiters.notify,
    database: join(installation(t).paths.home, 'test.db'),
    concurrency: 3,
    behaviors: {
      coordinator: () => async (message, ctx) => {
        if (message.outcome) {
          answering.resolve();
          await release.promise;
          return;
        }
        ctx.request('one', { receiver: writer, content: 'write' });
        ctx.request('two', { receiver: editor, content: 'edit' });
        await finishEditing.promise;
        return { type: 'defer' };
      },
      writer: () => async () => {
        writerStarted.resolve();
        await release.promise;
      },
      editor: () => async () => {
        editorStarted.resolve();
        await finishEditing.promise;
      },
    },
  });
  t.onTestFinished(() => {
    finishEditing.resolve();
    release.resolve();
    return runtime.shutdown();
  });
  const alice = runtime.spawn('alice', 'coordinator');
  const writer = runtime.spawn('writer', 'writer');
  const editor = runtime.spawn('editor', 'editor');
  const names = new Map([
    [alice.id, 'alice'],
    [writer.id, 'writer'],
    [editor.id, 'editor'],
  ]);
  const route = requests(
    runtime,
    waiters,
    () => {},
    (id) => names.get(id) ?? 'unknown',
  );
  async function running(query = '') {
    const result = await route({
      method: 'GET',
      url: new URL(`http://localhost/requests/req${query}`),
      signal: new AbortController().signal,
      body: {},
    });
    assert.ok('status' in result);
    assert.equal(result.status, 'running');
    return result;
  }
  runtime.send('req', { receiver: alice, content: 'compose' });
  await Promise.all([writerStarted.promise, editorStarted.promise]);
  const current = await running('?follow');
  assert.deepEqual(current.runningAgents, ['alice', 'editor', 'writer']);
  assert.ok('cursor' in current);
  const next = running(`?follow=${current.cursor}`);
  finishEditing.resolve();
  const changed = await next;
  assert.notDeepEqual(changed.runningAgents, current.runningAgents);
  await answering.promise;
  assert.deepEqual((await running()).runningAgents, ['alice', 'writer']);
});
