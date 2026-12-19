import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'vitest';
import { createRuntime } from '../../src/actor/runtime.ts';
import { requests } from '../../src/server/requests.ts';
import { createWaiters } from '../../src/server/wait.ts';
import { installation, reviewer } from './fixture.ts';

test('follow wakes on claim and rechecks the snapshot on reconnect', {
  timeout: 3000,
}, async (t) => {
  const waiters = createWaiters();
  const release = Promise.withResolvers<void>();
  const runtime = createRuntime({
    database: join(installation(t).paths.home, 'test.db'),
    deferDispatch: true,
    onChange: waiters.notify,
    behaviors: { bot: () => async () => release.promise },
  });
  t.onTestFinished(() => {
    release.resolve();
    return runtime.shutdown();
  });
  const receiver = runtime.spawn('agent', 'bot');
  const route = requests(
    runtime,
    waiters,
    () => {},
    () => 'alice',
  );
  const follow = (cursor = '', signal = new AbortController().signal) =>
    route({
      method: 'GET',
      url: new URL(`http://localhost/requests/job?follow=${cursor}`),
      signal,
      body: {},
    });
  runtime.send('job', { receiver, content: 'private' });
  const pending = await follow();
  assert.ok('cursor' in pending && typeof pending.cursor === 'string');
  assert.equal(pending.status, 'pending');
  const watching = follow(pending.cursor);
  waiters.notify();
  runtime.activate();
  const running = await watching;
  assert.ok('cursor' in running && typeof running.cursor === 'string');
  assert.deepEqual(running, {
    status: 'running',
    runningAgents: ['alice'],
    cursor: running.cursor,
  });
  assert.deepEqual(await follow(pending.cursor), running);
  const controller = new AbortController();
  const cancelled = follow(running.cursor, controller.signal);
  controller.abort();
  await assert.rejects(Promise.resolve(cancelled), /Wait cancelled/);
  release.resolve();
  const done = await follow(running.cursor);
  assert.ok('status' in done);
  assert.equal(done.status, 'completed');
  assert.equal('cursor' in done, false);
});

function watch(t: TestContext, home: string, args: string[], isTerminal = false) {
  const flags = isTerminal
    ? ['--import', 'data:text/javascript,process.stdout.isTTY=process.stderr.isTTY=true']
    : [];
  const child = spawn(process.execPath, [...flags, 'src/cli/main.ts', '--home', home, ...args]);
  t.onTestFinished(() => {
    child.kill();
  });
  let stdout = '';
  let stderr = '';
  const running = Promise.withResolvers<void>();
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
    if (stderr.includes('Running: review')) {
      running.resolve();
    }
  });
  const end = once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
  return {
    end,
    ready: Promise.race([running.promise, end.then((result) => assert.fail(result.stderr))]),
  };
}

test('interactive send and explicit follow report live progress separately from results', {
  timeout: 10000,
}, async (t) => {
  const f = await reviewer(t);
  const send = watch(t, f.paths.home, ['send', 'review', 'paused', '--id', 'job'], true);
  await send.ready;
  const show = watch(t, f.paths.home, ['show', 'job', '--follow']);
  await show.ready;
  writeFileSync(join(f.agent.workspace, 'release'), '');
  const sent = await send.end;
  assert.equal(sent.code, 0, sent.stderr);
  assert.equal(sent.stdout, 'OK\n');
  assert.match(sent.stderr, /^job\n(?:Pending\n)?Running: review\n$/u);
  const shown = await show.end;
  assert.equal(shown.code, 0, shown.stderr);
  assert.equal(shown.stderr, 'Running: review\n');
  assert.equal(shown.stdout, f.cli('show', 'job').stdout);
  const json = f.cli('show', 'job', '--follow', '--json');
  assert.equal(json.status, 0, json.stderr);
  assert.equal(json.stderr, '');
  assert.equal(JSON.parse(json.stdout).reply, 'OK');
  assert.equal(f.cli('show', '--agent', 'review', '--follow').status, 2);
  await f.stop();
});

test('following a blocked request returns the same recovery guidance as show', async (t) => {
  const f = await reviewer(t);
  const sent = f.cli('send', 'review', 'exit', '--id', 'held');
  assert.equal(sent.status, 1);
  assert.doesNotMatch(sent.stderr, /Running:|Pending/);
  const shown = f.cli('show', 'held', '--follow');
  assert.equal(shown.status, 0);
  assert.equal(shown.stderr, '');
  assert.match(shown.stdout, /doctor held --agent=review/);
  assert.equal(shown.stdout, f.cli('show', 'held').stdout);
  const json = f.cli('show', 'held', '--follow', '--json');
  assert.equal(json.status, 0);
  assert.equal(json.stderr, '');
  assert.equal(JSON.parse(json.stdout).status, 'blocked');
  await f.stop();
});
