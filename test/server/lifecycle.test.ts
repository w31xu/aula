import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { call } from '../../src/cli/client.ts';
import { dropResponse, reviewer } from './fixture.ts';

test('reset checks the original session across lost responses, races and restart', async (t) => {
  const f = await reviewer(t);
  const { home } = f.paths;
  const path = `/agents/${f.agent.id}`;
  const reset = (expectedSessionId?: string) =>
    call(home, `${path}/reset`, 'POST', { expectedSessionId });
  await assert.rejects(reset(), /Invalid/);
  await dropResponse(f.paths.socket, `${path}/reset`, { expectedSessionId: f.agent.sessionId });
  assert.equal(f.cli('send', 'review', 'hello').stdout, 'OK\n');
  const before = await call<{ sessionId: string }>(home, path);
  assert.notEqual(before.sessionId, f.agent.sessionId);
  await f.stop();
  const stop = await f.start();
  await assert.rejects(reset(f.agent.sessionId), /changed/);
  assert.deepEqual(await call(home, path), before);
  assert.equal(f.cli('send', 'review', 'hello').stdout, 'OK\n');
  assert.match(readFileSync(join(f.agent.workspace, 'events'), 'utf8'), /thread\/resume/);
  const results = await Promise.allSettled([reset(before.sessionId), reset(before.sessionId)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(f.cli('reset', 'review').status, 0);
  await stop();
});

test('retirement recovers before name reuse and keeps receipts tied to original actor', async (t) => {
  const f = await reviewer(t);
  const input = { requestId: 'first', agentId: f.agent.id, content: 'hello' };
  assert.equal(f.cli('send', 'review', 'hello', '--id', 'first').stdout, 'OK\n');
  const submit = () => call(f.paths.home, '/requests', 'POST', input);
  const receipt = await submit();
  assert.equal(f.cli('stop', 'review').status, 0);
  assert.deepEqual(await submit(), receipt);
  assert.equal(f.cli('send', 'review', 'hello').status, 1);
  assert.equal(f.cli('start', 'review').status, 0);
  await f.stop();
  const db = new DatabaseSync(f.paths.database);
  db.exec("UPDATE agents SET stage='removing'");
  db.close();
  const stop = await f.start();
  const next = JSON.parse(
    f.cli('--json', 'create', 'review', '--role', 'bot', '--backend', 'codex').stdout,
  );
  assert.notEqual(next.id, f.agent.id);
  await assert.rejects(call(f.paths.home, `/agents/${f.agent.id}/stop`, 'POST'), /Unknown/);
  assert.deepEqual(await submit(), receipt);
  assert.equal(JSON.parse(f.cli('--json', 'show', 'first').stdout).reply, 'OK');
  assert.equal(f.cli('remove', 'review').status, 0);
  assert.deepEqual(JSON.parse(f.cli('--json', 'list', '--all').stdout), []);
  await stop();
});

test('stop drains the current turn and reset preserves unattempted work', async (t) => {
  const f = await reviewer(t);
  const { home } = f.paths;
  const send = (requestId: string, content: string) =>
    call(home, '/requests', 'POST', { agentId: f.agent.id, requestId, content });
  await send('live', 'paused');
  await send('next', 'hello');
  const path = `/agents/${f.agent.id}`;
  const show = () => call<{ status: string }>(home, '/requests/live');
  for (let i = 0; i < 100 && (await show()).status !== 'running'; i++) {
    await delay(10);
  }
  assert.equal((await show()).status, 'running');
  await assert.rejects(call(home, path, 'DELETE'), /empty/);
  const stopped = call(home, `${path}/stop`, 'POST');
  for (
    let i = 0;
    i < 100 && (await call<{ status: string }>(home, path)).status !== 'stopped';
    i++
  ) {
    await delay(10);
  }
  await assert.rejects(send('extra', 'hello'), /busy/);
  writeFileSync(join(f.agent.workspace, 'release'), '');
  await stopped;
  assert.equal(JSON.parse(f.cli('--json', 'show', 'live').stdout).reply, 'OK');
  assert.equal(JSON.parse(f.cli('--json', 'show', 'next').stdout).status, 'blocked');
  assert.equal(f.cli('reset', 'review').status, 0);
  assert.equal(f.cli('send', 'review', 'hello', '--id', 'next').stdout, 'OK\n');
  await f.stop();
});

test('starting a failed agent preserves held inputs in their original session', async (t) => {
  const f = await reviewer(t);
  assert.equal(f.cli('send', 'review', 'exit', '--id', 'held').status, 1);
  await f.stop();
  const db = new DatabaseSync(f.paths.database);
  db.exec("UPDATE actors SET status='failed'");
  db.close();
  const stop = await f.start();
  assert.equal(JSON.parse(f.cli('--json', 'inspect', 'review').stdout).status, 'failed');
  assert.equal(f.cli('start', 'review').status, 0);
  assert.equal(f.cli('reset', 'review').status, 1);
  const after = JSON.parse(f.cli('--json', 'inspect', 'review').stdout);
  assert.equal(after.sessionId, f.agent.sessionId);
  assert.equal(after.status, 'stopped');
  assert.equal(JSON.parse(f.cli('--json', 'show', 'held').stdout).head.attempt, 1);
  await stop();
});
