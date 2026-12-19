import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'vitest';
import { createBindings } from '../../src/agent/bindings.ts';
import type { RunInput } from '../../src/agent/types.ts';

export function fixture(t: TestContext) {
  const workspace = mkdtempSync(join(tmpdir(), 'aula-cli-'));
  const db = new DatabaseSync(join(workspace, 'sessions.db'));
  const bindings = createBindings(db);
  bindings.provision('a');
  const executable = join(workspace, 'provider.ts');
  copyFileSync(new URL('./provider.ts', import.meta.url), executable);
  chmodSync(executable, 0o700);
  t.onTestFinished(() => {
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  const file = join(workspace, 'events');
  const events = () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []);
  return {
    options: {
      permissions: 'restricted' as const,
      workspace,
      executable,
      bindings,
      model: 'test-model',
    },
    events,
    async waitFor(event: string, count = 1) {
      const deadline = Date.now() + 5000;
      while (events().filter((value) => value === event).length < count) {
        if (Date.now() > deadline) {
          throw new Error('Missing event');
        }
        await delay(5);
      }
    },
    input(content = 'hello', signal = new AbortController().signal, agentId = 'a'): RunInput {
      return {
        agentId,
        instructions: 'Review changes.',
        signal,
        message: {
          sender: null,
          receiver: { id: agentId },
          id: randomUUID(),
          createdAt: 0,
          content,
        },
      };
    },
  };
}
