#!/usr/bin/env node
import assert from 'node:assert/strict';
import { appendFileSync, realpathSync } from 'node:fs';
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
async function main() {
  for await (const line of createInterface({ input: process.stdin })) {
    const packet = JSON.parse(line);
    appendFileSync('events', `${packet.method}\n`);
    codex(packet);
  }
}
await main();
