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
    const completing =
      sql === 'COMMIT' && this.prepare("SELECT 1 FROM deliveries WHERE status = 'completed'").get();
    if (completing && point === 'before-commit') {
      interrupt(point);
    }
    exec.call(this, sql);
    if (completing) {
      interrupt(point);
    }
  });
}

export function openAgentRuntime(workspace: string) {
  const executable = join(workspace, 'provider.ts');
  const db = new DatabaseSync(join(workspace, 'sessions.db'));
  const bindings = createBindings(db);
  const backend = createCodexBackend({
    permissions: 'restricted',
    workspace,
    bindings,
    executable,
    model: 'test-model',
  });
  const database = join(workspace, 'actors.db');
  const agent = createAgentBehavior({ instructions: 'Review changes.', backend });
  const runtime = createRuntime({ database, behaviors: { agent } });
  return { runtime, bindings, db };
}

async function run(workspace: string, point: string) {
  const { runtime, bindings } = openAgentRuntime(workspace);
  const agent = runtime.spawn('review', 'agent');
  bindings.provision(agent.id);
  if (point === 'bound') {
    const bind = bindings.bind;
    mock.method(bindings, 'bind', (...args: Parameters<typeof bind>) => {
      bind(...args);
      interrupt(point);
    });
  }
  if (point !== 'bound' && point !== 'prompt') {
    armCommit(point);
  }
  const task = point === 'silent' ? 'silent' : 'hello';
  const content = point === 'prompt' ? 'cancel' : task;
  runtime.send('request', { receiver: agent, content });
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
