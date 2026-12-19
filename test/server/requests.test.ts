import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { call } from '../../src/cli/client.ts';
import type { RequestResult } from '../../src/protocol.ts';
import { dropResponse, reviewer } from './fixture.ts';

test('direct requests survive restart and repeated submission without another prompt', async (t) => {
  const f = await reviewer(t);
  const args = ['send', 'review', 'hello', '--id', 'one'];
  await dropResponse(f.paths.socket, '/requests', {
    agentId: f.agent.id,
    requestId: 'one',
    content: 'hello',
  });
  const first = f.cli(...args);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, 'OK\n');
  assert.match(first.stderr, /one/);
  assert.equal(f.cli(...args, '--detach').stdout, 'one\n');
  assert.equal(f.cli('send', 'review', 'other', '--id', 'one').status, 1);
  const silent = f.cli('send', 'review', 'silent', '--id', 'two');
  assert.equal(silent.status, 0, silent.stderr);
  assert.equal(silent.stdout, '');
  assert.equal(f.cli('create', 'second', '--role', 'bot', '--backend', 'codex').status, 0);
  assert.equal(f.cli('send', 'second', 'hello').stdout, 'OK\n');
  const list = JSON.parse(f.cli('--json', 'show', '--agent', 'review', '--limit', '1').stdout);
  assert.equal(list.length, 1);
  assert.equal(list[0].requestId, 'two');
  assert.equal(list[0].status, 'completed');
  assert.equal(f.cli('show', '--agent', 'review', '--limit', '101').status, 2);
  await f.stop();
  const stop = await f.start();
  assert.equal(JSON.parse(f.cli('--json', 'show', 'one').stdout).reply, 'OK');
  assert.equal(f.cli(...args).stdout, 'OK\n');
  assert.equal(f.cli('show', 'absent').status, 1);
  const events = readFileSync(join(f.agent.workspace, 'events'), 'utf8').split('\n');
  assert.equal(events.filter((event) => event === 'turn/start').length, 2);
  await stop();
});

test('held head blocks later work and a full mailbox still accepts duplicates', async (t) => {
  const f = await reviewer(t);
  const send = (n: number) =>
    call(f.paths.home, '/requests', 'POST', {
      agentId: f.agent.id,
      requestId: String(n),
      content: 'exit',
    });
  assert.equal(f.cli('send', 'review', 'exit', '--id', '0').status, 1);
  const duplicate = await send(0);
  for (let i = 1; i < 100; i++) {
    await send(i);
  }
  await assert.rejects(send(100), /full/);
  assert.deepEqual(await send(0), duplicate);
  const later = JSON.parse(f.cli('--json', 'show', '99').stdout);
  assert.equal(later.status, 'blocked');
  assert.equal(later.head.id, JSON.parse(f.cli('--json', 'show', '0').stdout).message.id);
  await f.stop();
});

test('operator request IDs with path and query characters round-trip through send and show', async (t) => {
  const f = await reviewer(t);
  const id = 'review/a%2Fb?#';
  const sent = f.cli('--json', 'send', 'review', 'hello', '--id', id, '--detach');
  assert.equal(sent.status, 0, sent.stderr);
  assert.deepEqual(JSON.parse(sent.stdout), { requestId: id, status: 'accepted' });
  const shown = JSON.parse(f.cli('--json', 'show', id).stdout);
  assert.equal(shown.requestId, id);
  assert.equal(shown.message.content, 'hello');
  await f.stop();
});

test('accepted IDs round-trip through the HTTP request path', async (t) => {
  const f = await reviewer(t);
  const submit = (requestId: string) =>
    call(f.paths.home, '/requests', 'POST', {
      requestId,
      agentId: f.agent.id,
      content: 'hello',
    });
  for (const id of ['..', '.', 'line\nbreak', 'x'.repeat(20000)]) {
    await assert.rejects(submit(id), /Invalid request ID/);
  }
  const id = 'a/b?#%';
  await submit(id);
  assert.equal(JSON.parse(f.cli('--json', 'show', id).stdout).requestId, id);
  await f.stop();
});

test('lookup and submission reject malformed request IDs', async (t) => {
  const f = await reviewer(t);
  for (const id of ['a\0b', 'a\nb', 'x'.repeat(513)]) {
    await assert.rejects(
      call(f.paths.home, `/requests/${encodeURIComponent(id)}`),
      /Invalid request ID/,
    );
    await assert.rejects(
      call(f.paths.home, '/requests', 'POST', {
        agentId: f.agent.id,
        requestId: id,
        content: 'hello',
      }),
      /Invalid request ID/,
    );
  }
  await f.stop();
});

test('wait returns the saved answer with or without a connected peer', {
  timeout: 9000,
}, async (t) => {
  const f = await reviewer(t);
  const { home, socket } = f.paths;
  await call(home, '/requests', 'POST', {
    requestId: 'open',
    agentId: f.agent.id,
    content: 'paused',
  });
  const path = '/requests/open?wait';
  const peer = request({ socketPath: socket, path, agent: false });
  peer.on('error', () => {});
  peer.end();
  const result = call<RequestResult>(home, path);
  await delay(70);
  peer.destroy();
  writeFileSync(join(f.agent.workspace, 'release'), '');
  assert.equal((await result).reply, 'OK');
  assert.deepEqual(await call(home, path), await call(home, '/requests/open'));
  await f.stop();
});
