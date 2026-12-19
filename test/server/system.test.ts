import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parse, stringify } from 'smol-toml';
import { call } from '../../src/cli/client.ts';
import { reviewer } from './fixture.ts';

function events(home: string) {
  return readFileSync(join(home, 'events'), 'utf8').split('\n');
}

test('shutdown stops dispatch while another agent is still being reset', async (t) => {
  const f = await reviewer(t);
  const { home, socket, file, database } = f.paths;
  await f.stop();
  writeFileSync(
    file,
    stringify({ ...parse(readFileSync(file, 'utf8')), runtime: { concurrency: 2 } }),
  );
  const stop = await f.start();
  const workspace = join(home, 'other');
  mkdirSync(workspace);
  const other = JSON.parse(
    f.cli(
      'create',
      'other',
      '--backend',
      'codex',
      '--instructions',
      'Review changes.',
      '--workspace',
      workspace,
    ).stdout,
  );
  const send = (agentId: string, content: string, requestId: string) =>
    call(home, '/requests', 'POST', { agentId, content, requestId });
  await send(f.agent.id, 'paused', 'first');
  await send(other.id, 'paused', 'second');
  await send(other.id, 'hello', 'third');
  const path = `/agents/${f.agent.id}`;
  const reset = call(home, `${path}/reset`, 'POST', { expectedSessionId: f.agent.sessionId }).catch(
    () => undefined,
  );
  for (
    let i = 0;
    i < 100 && (await call<{ status: string }>(home, path)).status !== 'stopped';
    i++
  ) {
    await delay(10);
  }
  assert.equal((await call<{ status: string }>(home, path)).status, 'stopped');
  const exiting = stop();
  await reset;
  assert.equal(existsSync(socket), false);
  writeFileSync(join(workspace, 'release'), '');
  for (let i = 0; i < 50; i++) {
    if (
      existsSync(join(workspace, 'events')) &&
      events(workspace).filter((x) => x === 'turn/start').length === 2
    ) {
      break;
    }
    await delay(10);
  }
  writeFileSync(join(home, 'release'), '');
  assert.deepEqual(await exiting, [0, null]);
  const db = new DatabaseSync(database);
  const last = db
    .prepare('SELECT status FROM deliveries WHERE actor_id=? ORDER BY sequence DESC LIMIT 1')
    .get(other.id);
  const session = db.prepare('SELECT session_id FROM bindings WHERE agent_id=?').get(f.agent.id);
  db.close();
  assert.notEqual(session?.session_id, f.agent.sessionId);
  assert.equal(last?.status, 'pending');
});
