import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntime } from '../../src/actor/runtime.ts';
import { createCodexBackend } from '../../src/agent/backends/codex.ts';
import { createAgentBehavior } from '../../src/agent/behavior.ts';
import { createBindings } from '../../src/agent/bindings.ts';

function interrupt(point: string) {
  writeSync(1, `${point}\n`);
  process.kill(process.pid, 'SIGKILL');
}

function armCommit(point: string) {
  const exec = DatabaseSync.prototype.exec;
  mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql !== 'COMMIT') {
      return;
    }
    const row = this.prepare(
      "SELECT status FROM deliveries JOIN messages ON message_id=messages.id WHERE content IN ('hello','silent')",
    ).get();
    if (row?.status === point) {
      interrupt(point);
    }
  });
}

export function openAgentRuntime(workspace: string, content = 'hello') {
  const executable = join(workspace, 'provider.ts');
  const db = new DatabaseSync(join(workspace, 'sessions.db'));
  const bindings = createBindings(db);
  const backend = createCodexBackend({ workspace, bindings, executable, model: 'test-model' });
  const replies: string[] = [];
  const database = join(workspace, 'actors.db');
  const agent = createAgentBehavior({ instructions: 'Review changes.', backend });
  const runtime = createRuntime({
    database,
    behaviors: {
      agent,
      entry: () => async (message) => {
        if (message.sender === null) {
          return { receiver: { id: message.content }, content };
        }
        replies.push(message.content);
        return;
      },
    },
  });
  return { runtime, bindings, replies, db };
}

async function run(workspace: string, point: string) {
  const task = point === 'completed' ? 'silent' : 'hello';
  const { runtime, bindings } = openAgentRuntime(workspace, point === 'prompt' ? 'cancel' : task);
  const agent = runtime.spawn('review', 'agent');
  const entry = runtime.spawn('entry', 'entry');
  bindings.provision(agent.id);
  if (point === 'bound') {
    const bind = bindings.bind;
    mock.method(bindings, 'bind', (...args: Parameters<typeof bind>) => {
      bind(...args);
      interrupt(point);
    });
  }
  if (point === 'prepared' || point === 'completed') {
    armCommit(point);
  }
  runtime.send('request', { receiver: entry, content: agent.id });
  if (point === 'prompt') {
    const path = join(workspace, 'events');
    while (!existsSync(path) || !readFileSync(path, 'utf8').includes('turn/start')) {
      await delay(5);
    }
    interrupt(point);
  }
}

if (import.meta.main) {
  const [, , DIRECTORY, POINT] = process.argv;
  assert.ok(DIRECTORY && POINT);
  await run(DIRECTORY, POINT);
}
