import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { call } from '../../src/cli/client.ts';
import type { AgentDetails, RequestResult } from '../../src/protocol.ts';
import { installation } from './fixture.ts';

async function setup(t: TestContext, isVerified = true) {
  const f = installation(t);
  const { home } = f.paths;
  const executable = join(home, 'codex.ts');
  copyFileSync(new URL('../agent/provider.ts', import.meta.url), executable);
  chmodSync(executable, 0o700);
  symlinkSync(executable, join(home, 'codex'));
  symlinkSync(resolve('src/cli/main.ts'), join(home, 'aula'));
  const project = join(home, 'project');
  mkdirSync(project);
  const stop = await f.start(isVerified);
  function create(name: string, ...args: string[]) {
    const result = f.cli(
      '--json',
      'create',
      name,
      '--backend',
      'codex',
      '--role',

      args.length > 0 ? 'worker' : 'bot',
      ...args,
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as AgentDetails;
  }
  const alice = create('alice');
  const bob = create('bob');
  const worker = create(
    'reviewer',
    '--workspace',
    project,
    '--instructions',
    'Review changes.',
    '--bot',
    'bob',
  );
  return { ...f, stop, alice, bob, worker, home };
}

async function until(isReady: () => boolean) {
  for (let n = 0; n < 500; n++) {
    if (isReady()) {
      return;
    }
    await delay(10);
  }
  assert.fail('Expected fixture state');
}
test('one slot resumes the full chain after shutdown between delegation and worker dispatch', {
  timeout: 18000,
}, async (t) => {
  const f = await setup(t);
  const other = await setup(t);
  writeFileSync(join(f.alice.workspace, 'other'), other.home);
  assert.equal(f.cli('send', 'alice', 'delegate', '--id', 'root', '--detach').status, 0);
  await until(() => existsSync(join(f.bob.workspace, 'sent')));
  assert.equal(f.cli('unlink', 'reviewer').status, 1);
  assert.equal(f.cli('reset', 'alice').status, 1);
  assert.equal(f.cli('remove', 'alice').status, 1);
  const shutdown = f.stop();
  await until(() => !existsSync(f.paths.socket));
  writeFileSync(join(f.bob.workspace, 'release'), '');
  assert.deepEqual(await shutdown, [0, null]);
  assert.equal(existsSync(join(f.worker.workspace, 'events')), false);
  const stop = await f.start(true);
  const result = await call<RequestResult>(f.home, '/requests/root?wait');
  assert.equal(result.reply, 'Alice: Bob: reviewed');
  for (const name of ['alice', 'bob', 'reviewer']) {
    const agent = JSON.parse(f.cli('--json', 'inspect', name).stdout);
    assert.equal(agent.occupancy, 0);
    assert.equal(agent.outstanding, 0);
  }
  assert.equal(
    readFileSync(join(f.worker.workspace, 'events'), 'utf8').split('turn/start').length,
    2,
  );
  assert.equal(existsSync(join(other.bob.workspace, 'events')), false);
  await stop();
  const close = await f.start(true);
  assert.deepEqual(await call(f.home, '/requests/root'), result);
  await close();
  await other.stop();
});

test('partial turn context cannot fall back to operator management', async (t) => {
  const f = await setup(t, false);
  const env = { ...process.env };
  env.AULA_AGENT_ID = f.alice.id;
  const result = spawnSync(
    process.execPath,
    ['src/cli/main.ts', 'stop', 'alice', '--home', f.home],
    { env, encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /context/i);
  assert.equal(f.cli('send', 'alice', 'unverified').stdout, 'unavailable\n');
  assert.doesNotMatch(readFileSync(join(f.alice.workspace, 'instructions'), 'utf8'), /aula send/);
  assert.equal(existsSync(join(f.bob.workspace, 'events')), false);
  await f.stop();
});

function post(socketPath: string, path: string, header: string, body: unknown) {
  return new Promise<number | undefined>((resolveStatus, reject) => {
    const req = request(
      { socketPath, path, agent: false, method: 'POST', headers: { 'x-aula-turn': header } },
      (res) => {
        res.resume();
        resolveStatus(res.statusCode);
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('a new attempt recovers the receipt but an old or expired context cannot send', {
  timeout: 12000,
}, async (t) => {
  const f = await setup(t);
  const first = f.cli('send', 'alice', 'retry send', '--id', 'root');
  assert.match(first.stderr, /blocked/);
  const [held] = JSON.parse(f.cli('doctor', 'held', '--all', '--json').stdout);
  const header = (attempt: number) => JSON.stringify([f.alice.id, held.message.id, attempt]);
  const body = { agentId: f.bob.id, requestId: 'same', content: 'hello' };
  const submit = (value: string) => post(f.paths.socket, '/requests', value, body);
  assert.equal(await submit(header(1)), 403);
  assert.equal(
    f.cli('doctor', 'resolve', held.message.id, 'retry', '--revision', String(held.revision))
      .status,
    0,
  );
  await until(() => existsSync(join(f.alice.workspace, 'retried')));
  assert.equal(await submit(header(1)), 403);
  assert.equal(await submit('[]'), 403);
  assert.equal(await submit(JSON.stringify([f.bob.id, held.message.id, 2])), 403);
  assert.equal(await submit(header(2)), 200);
  assert.equal(await post(f.paths.socket, `/agents/${f.bob.id}/stop`, header(2), {}), 403);
  assert.equal(JSON.parse(f.cli('inspect', 'alice', '--json').stdout).outstanding, 1);
  writeFileSync(join(f.alice.workspace, 'release'), '');
  const result = await call<RequestResult>(f.home, '/requests/root?wait');
  assert.equal(result.reply, 'Bob: OK');
  assert.equal(await submit(header(2)), 403);
  assert.equal(readFileSync(join(f.bob.workspace, 'events'), 'utf8').split('turn/start').length, 2);
  await f.stop();
});

test('unlink and admission cannot both win for a paused bot', async (t) => {
  const f = await setup(t);
  await call(f.home, '/requests', 'POST', { requestId: 'a', content: 'paused', agentId: f.bob.id });
  await until(
    () =>
      existsSync(join(f.bob.workspace, 'events')) &&
      readFileSync(join(f.bob.workspace, 'events'), 'utf8').includes('paused'),
  );
  const root = await call<RequestResult>(f.home, '/requests/a');
  const header = JSON.stringify([f.bob.id, root.message.id, 1]);
  const send = post(f.paths.socket, '/requests', header, {
    agentId: f.worker.id,
    content: 'review',
    requestId: 'ask',
  });
  const unlink = call(f.home, `/agents/${f.worker.id}/unlink`, 'POST').then(
    () => true,
    () => false,
  );
  const [accepted, removed] = await Promise.all([send, unlink]);
  assert.equal(accepted === 200, !removed);
  writeFileSync(join(f.bob.workspace, 'release'), '');
  await call(f.home, '/requests/a?wait');
  await f.stop();
});
