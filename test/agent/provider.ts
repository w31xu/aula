#!/usr/bin/env node
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

function send(packet: unknown) {
  process.stdout.write(`${JSON.stringify(packet)}\n`);
}
let prompt = '';
function complete(status: string) {
  send({ method: 'turn/completed', params: { threadId: 'thread-a', turn: { id: 't', status } } });
}
function codex({ id, method, params }: Record<string, unknown>) {
  const config = params as {
    cwd: string;
    sandbox: string;
    approvalPolicy: string;
    threadId: string;
    model: string;
    developerInstructions: string;
    input: { text: string }[];
  };
  const reply = (result: unknown) => send({ id, result });
  if (method === 'initialize') {
    reply({});
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    assert.equal(config.sandbox, 'read-only');
    assert.equal(config.approvalPolicy, 'never');
    assert.equal(realpathSync(config.cwd), realpathSync('.'));
    assert.equal(config.model, 'test-model');
    assert.match(config.developerInstructions, /Review changes/);
    if (config.threadId === 'missing') {
      send({ id, error: { code: 1 } });
      return;
    }
    reply({ thread: { id: 'thread-a' } });
  }
  if (method === 'turn/start') {
    prompt = config.input[0]?.text ?? '';
    if (prompt === 'exit') {
      process.exit(1);
    }
    reply({ turn: { id: 't' } });
    if (prompt === 'cancel') {
      return;
    }
    answerCodex();
  }
  if (method === 'turn/interrupt') {
    complete(prompt === 'cancel' ? 'interrupted' : 'completed');
  }
}
function answerCodex() {
  const result = prompt === 'hello' ? { type: 'reply', content: 'OK' } : { type: 'silent' };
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
function pi(packet: Record<string, unknown>) {
  const file = join(process.cwd(), 'pi.jsonl');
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
    if (prompt === 'cancel' || prompt === 'late') {
      return;
    }
  }
  const failure = packet.type === 'abort' ? 'aborted' : 'error';
  const stopReason = prompt === 'cancel' || prompt === 'error' ? failure : 'stop';
  const reply = prompt === 'silent' ? { type: 'silent' } : { type: 'reply', content: 'OK' };
  const content = [
    { type: 'thinking' },
    { type: 'text', text: '' },
    { type: 'text', text: JSON.stringify(reply) },
  ];
  if (prompt !== 'stale') {
    send({ type: 'message_end', message: { role: 'assistant', content, stopReason } });
  }
  send({ type: 'agent_end', messages: [{ role: 'assistant', content, stopReason }] });
}

async function main() {
  for await (const line of createInterface({ input: process.stdin })) {
    const packet = JSON.parse(line);
    appendFileSync('events', `${packet.method ?? packet.type}\n`);
    if (process.argv[2] === '--mode') {
      pi(packet);
    } else {
      codex(packet);
    }
  }
}
await main();
