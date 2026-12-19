#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

function send(packet: unknown) {
  process.stdout.write(`${JSON.stringify(packet)}\n`);
}
let prompt = '';
function complete(status: string) {
  send({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 't', status } } });
}
function openThread(id: unknown, thread: string | undefined) {
  if (thread === 'missing') {
    send({ id, error: { code: 1 } });
    return;
  }
  if (thread === undefined || !existsSync('writer')) {
    send({ id, result: { thread: { id: 'thread-a' } } });
    return;
  }
  let writer = readFileSync('writer', 'utf8');
  if (writer === 'once') {
    unlinkSync('writer');
    writer = '';
  }
  const message = writer || `thread ${thread} already has an active writer`;
  send({ id, error: { code: -32600, message } });
}

function checkInstructions(value: string) {
  if (existsSync('SOUL.md')) {
    appendFileSync('instructions', `${JSON.stringify(value)}\n`);
  } else {
    assert.match(value, /Review changes/);
  }
}
async function codex({ id, method, params }: Record<string, unknown>) {
  const config = params as {
    cwd: string;
    sandbox: string;
    approvalPolicy: string;
    threadId?: string;
    model: string;
    developerInstructions: string;
    input: { text: string }[];
  };
  const reply = (result: unknown) => send({ id, result });
  if (method === 'initialize') {
    reply({});
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    appendFileSync('sandbox-mode', `${config.sandbox}\n`);
    assert.equal(config.approvalPolicy, 'never');
    assert.equal(realpathSync(config.cwd), realpathSync('.'));
    assert.equal(config.model, 'test-model');
    checkInstructions(config.developerInstructions);
    openThread(id, config.threadId);
  }
  if (method === 'turn/start') {
    prompt = config.input[0]?.text ?? '';
    if (prompt === 'exit') {
      process.stderr.write('private provider error\n');
      process.exit(1);
    }
    if (prompt === 'early-answer') {
      const item = {
        type: 'agentMessage',
        text: JSON.stringify({ type: 'reply', content: 'early' }),
      };
      const early = { threadId: 'thread-a', turnId: 't', item };
      send({ method: 'item/completed', params: early });
      send({
        method: 'turn/completed',
        params: { threadId: 'other', turn: { id: 't', status: 'failed' } },
      });
      reply({ turn: { id: 't' } });
      send({
        method: 'item/completed',
        params: { ...early, item: { ...item, phase: 'commentary', text: 'ignore' } },
      });
      complete('completed');
      return;
    }
    reply({ turn: { id: 't' } });
    if (['cancel', 'ignore'].includes(prompt)) {
      return;
    }
    await answerCodex();
  }
  if (method === 'turn/interrupt' && prompt !== 'ignore') {
    complete(prompt === 'cancel' ? 'interrupted' : 'completed');
  }
}
function cli(...args: string[]) {
  return spawnSync('aula', args, { encoding: 'utf8', timeout: 2000 });
}

async function retrySend() {
  const sent = cli('send', 'bob', 'hello', '--id', 'same');
  assert.equal(sent.status, 0, sent.stderr);
  if (process.env.AULA_ATTEMPT === '1') {
    writeFileSync('receipt', sent.stdout);
    process.exit(1);
  }
  assert.equal(sent.stdout, readFileSync('receipt', 'utf8'));
  writeFileSync('retried', '');
  await pause();
  return { type: 'defer' };
}

function delegate(content: string, target = 'bob') {
  const sent = cli('send', target, content, '--id', content);
  assert.equal(sent.status, 0, sent.stderr);
  return { type: 'defer' };
}

function captureDirectory() {
  for (const args of [['--all'], ['--all', '--json'], ['--bot', 'bob']]) {
    const result = cli('list', ...args);
    assert.equal(result.status, 0, result.stderr);
    writeFileSync(args.join('_'), result.stdout);
  }
}

async function collaboration() {
  if (prompt === 'wait for reviewer') {
    return delegate('paused', 'reviewer');
  }
  if (prompt === 'wait for bob') {
    return delegate('paused');
  }
  if (prompt === 'blocked probe') {
    return delegate('exit');
  }
  if (prompt === 'fanout') {
    delegate('hello');
    delegate('silent');
    writeFileSync('sent', '');
    await pause();
    return { type: 'defer' };
  }
  if (prompt === 'unverified') {
    captureDirectory();
    assert.equal(cli('send', 'bob', 'hello').status, 1);
    return { type: 'reply', content: 'unavailable' };
  }
  if (prompt === 'retry send') {
    return retrySend();
  }
  if (prompt === 'delegate') {
    captureDirectory();
    assert.match(readFileSync('instructions', 'utf8'), /aula send/);
    assert.equal(cli('stop', 'bob').status, 1);
    const rejected = cli('send', 'reviewer', 'wrong');
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /linked to "bob"/);
    const unlinked = cli('send', 'free', 'wrong');
    assert.equal(unlinked.status, 1);
    assert.match(unlinked.stderr, /not linked to a bot/);
    const other = readFileSync('other', 'utf8');
    assert.match(cli('send', 'bob', 'wrong', '--home', other).stderr, /conflicts/);
    const first = cli('send', 'bob', 'delegate review', '--id', 'child');
    assert.equal(first.status, 0, first.stderr);
    assert.equal(cli('send', 'bob', 'delegate review', '--id', 'child').stdout, first.stdout);
    assert.equal(cli('send', 'bob', 'other', '--id', 'child').status, 1);
    return { type: 'defer' };
  }
  if (prompt === 'delegate review') {
    const sent = cli('send', 'reviewer', 'review', '--id', 'work');
    assert.equal(sent.status, 0, sent.stderr);
    writeFileSync('sent', sent.stdout);
    await pause();
    return { type: 'defer' };
  }
  if (prompt === 'review') {
    captureDirectory();
    assert.equal(cli('send', 'bob', 'bad').status, 1);
    return { type: 'reply', content: 'reviewed' };
  }
  if (prompt.startsWith('{"input":')) {
    return answerResult();
  }
  return;
}

function answerResult() {
  const result = JSON.parse(prompt);
  if (result.input === 'fanout') {
    assert.equal(cli('send', 'bob', 'denied').status, 1);
    return result.result === 'reply' ? { type: 'defer' } : { type: 'reply', content: 'both' };
  }
  const name = ['delegate', 'wait for bob'].includes(result.input) ? 'Alice' : 'Bob';
  return { type: 'reply', content: `${name}: ${result.content}` };
}

async function answerCodex() {
  if (prompt === 'paused') {
    await pause();
    prompt = 'hello';
  }

  const result =
    (await collaboration()) ??
    (prompt === 'hello' ? { type: 'reply', content: 'OK' } : { type: 'silent' });
  for (const turnId of ['t', 'other']) {
    const item = {
      type: 'agentMessage',
      text: turnId === 't' ? JSON.stringify(result) : 'wrong',
    };
    send({ method: 'item/completed', params: { threadId: 'thread-a', turnId, item } });
  }
  if (prompt !== 'late') {
    complete('completed');
  }
}
function parameter(key: string) {
  const index = process.argv.indexOf(key);
  return index === -1 ? undefined : process.argv[index + 1];
}
async function pause() {
  appendFileSync('events', 'paused\n');
  const deadline = Date.now() + 5000;
  while (!existsSync('release')) {
    if (Date.now() > deadline) {
      throw new Error('Missing release');
    }
    await delay(5);
  }
}
function probeAnswer(content: string) {
  if (content.endsWith('send probe')) {
    return delegate('hello');
  }
  return content.endsWith('silent') ? { type: 'silent' } : { type: 'reply', content: 'OK' };
}
async function pi(packet: Record<string, unknown>) {
  const file = parameter('--session') ?? join(process.cwd(), `${parameter('--session-id')}.jsonl`);
  if (packet.type === 'get_state') {
    assert.equal(process.argv.includes('--session-dir'), false);
    const id = parameter('--session-id') ?? readFileSync(file, 'utf8');
    assert.equal(parameter('--model'), 'test-model');
    assert.equal(parameter('--append-system-prompt')?.includes('Review changes.'), true);
    send({
      id: packet.id,
      type: 'response',
      success: true,
      data: { sessionId: id, sessionFile: file },
    });
    return;
  }
  if (packet.type === 'prompt') {
    const sessionId = parameter('--session-id');
    if (sessionId === undefined) {
      assert.equal(parameter('--session'), file);
    } else {
      writeFileSync(file, sessionId);
    }
    send({ id: packet.id, type: 'response', success: true });
    prompt = String(packet.message);
    if (prompt === 'paused') {
      await pause();
    }
    if (prompt === 'cancel' || prompt === 'late') {
      return;
    }
  }
  const failure = packet.type === 'abort' ? 'aborted' : 'error';
  const stopReason = prompt === 'cancel' || prompt === 'error' ? failure : 'stop';
  const reply = probeAnswer(prompt);
  const content = [
    { type: 'thinking' },
    { type: 'text', text: '' },
    { type: 'text', text: JSON.stringify(reply) },
  ];
  if (prompt !== 'stale') {
    send({ type: 'message_end', message: { role: 'assistant', content, stopReason } });
  }
  if (prompt === 'exit') {
    process.exit(1);
  }
  send({ type: 'agent_end', messages: [{ role: 'assistant', content, stopReason }] });
}

function chunk(sessionId: string, text: string) {
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    },
  });
}
let activePrompt: unknown;
function agy({ id, method, params }: Record<string, unknown>) {
  const config = params as { sessionId: string; modelId: string; prompt: { text: string }[] };
  const reply = (result: unknown) => send({ id, result });
  switch (method) {
    case 'initialize':
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: !existsSync('no-load') } });
      return;
    case 'session/new':
      reply({ sessionId: 's' });
      return;
    case 'session/load':
      assert.equal(config.sessionId, 's');
      chunk('s', 'stale');
      reply({});
      return;
    case 'session/set_model':
      assert.equal(config.modelId, 'test-model');
      reply({});
      return;
    case 'session/prompt': {
      activePrompt = id;
      const content = config.prompt[0]?.text ?? '';
      assert.match(content, /Review changes/);
      chunk('other', 'ignore');
      chunk('s', '');
      prompt = content;
      if (content.endsWith('cancel')) {
        chunk('s', 'partial');
        return;
      }
      if (content.endsWith('quota')) {
        chunk('s', 'Quota reached');
      } else {
        const answer = probeAnswer(content);
        chunk('s', '{');
        chunk('s', JSON.stringify(answer).slice(1));
      }
      if (content.endsWith('exit')) {
        process.exit(1);
      }
      if (!content.endsWith('late')) {
        reply({ stopReason: 'end_turn' });
      }
      return;
    }
    case 'session/cancel':
      assert.equal(config.sessionId, 's');
      send({
        id: activePrompt,
        result: { stopReason: prompt.endsWith('late') ? 'end_turn' : 'cancelled' },
      });
      return;
    default:
      throw new Error('Unexpected method');
  }
}

async function main() {
  appendFileSync(
    'tool-flags',
    `${JSON.stringify(
      process.argv
        .slice(2)
        .filter((arg) =>
          ['--sandbox', '--dangerously-skip-permissions', '--no-tools', '--tools', 'bash'].includes(
            arg,
          ),
        ),
    )}\n`,
  );
  const isUnresponsive = existsSync('unresponsive');
  if (isUnresponsive) {
    process.on('SIGTERM', () => appendFileSync('events', 'SIGTERM\n'));
    // Bound the fixture lifetime if the parent fails to force termination.
    setTimeout(() => {
      appendFileSync('events', 'watchdog\n');
      process.exit(1);
    }, 10000);
  }
  appendFileSync('children', `${process.pid}\n`);
  for await (const line of createInterface({ input: process.stdin })) {
    const packet = JSON.parse(line);
    appendFileSync('events', `${packet.method ?? packet.type}\n`);
    if (isUnresponsive && (packet.type === 'abort' || packet.method === 'session/cancel')) {
      continue;
    }
    if (process.argv[2] === '--mode') {
      await pi(packet);
    } else if (process.argv[2] === 'acp') {
      agy(packet);
    } else {
      await codex(packet);
    }
  }
}
await main();
