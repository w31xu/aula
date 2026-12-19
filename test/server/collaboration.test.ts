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
import { join, resolve as resolvePath } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { type TestContext, test } from 'vitest';
import { call } from '../../src/cli/client.ts';
import type { AgentDetails, RequestResult } from '../../src/protocol.ts';
import { installation } from './fixture.ts';

async function setup(t: TestContext, permissions = 'full') {
  const f = installation(t);
  const { home } = f.paths;
  const executable = join(home, 'codex.ts');
  copyFileSync(new URL('../agent/provider.ts', import.meta.url), executable);
  chmodSync(executable, 0o700);
  symlinkSync(executable, join(home, 'codex'));
  symlinkSync(resolvePath('src/cli/main.ts'), join(home, 'aula'));
  const project = join(home, 'project');
  mkdirSync(project);
  f.configure('test-model', permissions);
  const stop = await f.start();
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

function checkDirectory(f: Awaited<ReturnType<typeof setup>>, workspace: string) {
  for (const args of [['--all'], ['--all', '--json'], ['--bot', 'bob']]) {
    const expected = f.cli('list', ...args);
    assert.equal(expected.status, 0, expected.stderr);
    assert.equal(readFileSync(join(workspace, args.join('_')), 'utf8'), expected.stdout);
  }
}

function botPrompts(workspace: string): string[] {
  return readFileSync(join(workspace, 'instructions'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

async function until(isReady: () => boolean | Promise<boolean>) {
  for (let n = 0; n < 500; n++) {
    if (await isReady()) {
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
  const free = f.cli(
    'create',
    'free',
    '--role',
    'worker',
    '--backend',
    'codex',
    '--workspace',
    f.home,
  );
  assert.equal(free.status, 0, free.stderr);
  writeFileSync(join(f.alice.workspace, 'other'), other.home);
  assert.equal(f.cli('send', 'alice', 'delegate', '--id', 'root', '--detach').status, 0);
  await until(() => existsSync(join(f.bob.workspace, 'sent')));
  assert.match(f.cli('show', 'root').stdout, /Running Agents\s+bob/);
  assert.deepEqual(JSON.parse(f.cli('show', 'root', '--json').stdout).runningAgents, ['bob']);
  const [recent] = JSON.parse(f.cli('show', '--agent', 'alice', '--json').stdout);
  assert.equal(recent.status, 'running');
  assert.equal('runningAgents' in recent, false);
  assert.equal(f.cli('unlink', 'reviewer').status, 1);
  assert.equal(f.cli('reset', 'alice').status, 1);
  assert.equal(f.cli('remove', 'alice').status, 1);
  const shutdown = f.stop();
  await until(() => !existsSync(f.paths.socket));
  writeFileSync(join(f.bob.workspace, 'release'), '');
  assert.deepEqual(await shutdown, [0, null]);
  assert.equal(existsSync(join(f.worker.workspace, 'events')), false);
  const stop = await f.start();
  const result = await call<RequestResult>(f.home, '/requests/root?wait');
  assert.equal(result.reply, 'Alice: Bob: reviewed');
  checkDirectory(f, f.alice.workspace);
  checkDirectory(f, f.worker.workspace);
  const instructions = readFileSync(join(f.alice.workspace, 'instructions'), 'utf8');
  assert.match(instructions, /aula list --bots/);
  assert.match(instructions, /listing alone.*never defer/iu);
  assert.match(instructions, /alice/);
  const resumed = botPrompts(f.bob.workspace).at(-1) ?? '';
  assert.match(resumed, /Aula routes.*reply.*original caller/i);
  assert.match(resumed, /aula send.*new request.*never.*reply/i);
  assert.match(resumed, /result event.*input/i);
  assert.match(resumed, /never report a receipt as a result/i);
  assert.match(resumed, /new delegation.*send receipt.*before deferring/iu);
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
  const close = await f.start();
  assert.deepEqual(await call(f.home, '/requests/root'), result);
  await close();
  await other.stop();
});

test('partial turn context cannot fall back to operator management', async (t) => {
  const f = await setup(t, 'restricted');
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
  checkDirectory(f, f.alice.workspace);
  assert.doesNotMatch(readFileSync(join(f.alice.workspace, 'instructions'), 'utf8'), /aula send/);
  assert.equal(existsSync(join(f.bob.workspace, 'events')), false);
  await f.stop();
});

function withTurn(socketPath: string, path: string, header: string, body?: unknown) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        agent: false,
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-aula-turn': header },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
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
  const submit = (value: string) => withTurn(f.paths.socket, '/requests', value, body);
  assert.equal(await submit(header(1)), 403);
  assert.equal(
    f.cli('doctor', 'resolve', held.message.id, 'retry', '--revision', String(held.revision))
      .status,
    0,
  );
  await until(() => existsSync(join(f.alice.workspace, 'retried')));
  assert.equal(await submit(header(1)), 403);
  assert.equal(await withTurn(f.paths.socket, '/agents', header(1)), 403);
  assert.equal(await withTurn(f.paths.socket, '/agents', '[]'), 403);
  assert.equal(await withTurn(f.paths.socket, '/agents', header(2)), 200);
  assert.equal(await withTurn(f.paths.socket, `/agents/${f.bob.id}`, header(2)), 403);
  assert.equal(await submit('[]'), 403);
  assert.equal(await submit(JSON.stringify([f.bob.id, held.message.id, 2])), 403);
  assert.equal(await submit(header(2)), 200);
  assert.equal(await withTurn(f.paths.socket, `/agents/${f.bob.id}/stop`, header(2), {}), 403);
  assert.equal(JSON.parse(f.cli('inspect', 'alice', '--json').stdout).outstanding, 1);
  writeFileSync(join(f.alice.workspace, 'release'), '');
  const result = await call<RequestResult>(f.home, '/requests/root?wait');
  assert.equal(result.reply, 'Bob: OK');
  assert.equal(await submit(header(2)), 403);
  assert.equal(await withTurn(f.paths.socket, '/agents', header(2)), 403);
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
  const send = withTurn(f.paths.socket, '/requests', header, {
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

for (const ACTION of ['stop', 'reset']) {
  test(`${ACTION} excludes conflicting changes while a worker drains`, async (t) => {
    const f = await setup(t);
    const path = `/agents/${f.worker.id}`;
    const inspect = () => call<AgentDetails>(f.home, path);
    const change = (action: string) =>
      call<AgentDetails>(
        f.home,
        `${path}/${action}`,
        'POST',
        action === 'reset' ? { expectedSessionId: f.worker.sessionId } : {},
      );
    const events = join(f.worker.workspace, 'events');
    const sent = f.cli('send', 'bob', 'wait for reviewer', '--id', 'root', '--detach');
    assert.equal(sent.status, 0, sent.stderr);
    await until(() => existsSync(events) && readFileSync(events, 'utf8').includes('paused'));
    await assert.rejects(change('unlink'), /open requests/u);
    const draining = change(ACTION);
    await until(async () => (await inspect()).status === 'stopped');
    for (const action of ['start', 'reset', 'unlink', 'stop']) {
      await assert.rejects(change(action), /Agent busy/u);
    }
    writeFileSync(join(f.worker.workspace, 'release'), '');
    const worker = await draining;
    assert.equal(worker.bot, 'bob');
    assert.equal(worker.status, ACTION === 'stop' ? 'stopped' : 'enabled');
    assert.equal(worker.sessionId === f.worker.sessionId, ACTION === 'stop');
    const result = await call<RequestResult>(f.home, '/requests/root?wait');
    assert.equal(result.reply, 'Bob: OK');
    assert.equal((await change('unlink')).bot, null);
    assert.equal((await change('start')).sessionId, worker.sessionId);
    assert.equal(readFileSync(events, 'utf8').split('turn/start').length - 1, 1);
    await f.stop();
  });
}

test('restarting with reduced permissions revokes delegation on the same bot session', async (t) => {
  const f = await setup(t);
  assert.equal(f.cli('send', 'alice', 'hello').stdout, 'OK\n');
  const inspect = () => JSON.parse(f.cli('--json', 'inspect', 'alice').stdout);
  assert.equal(f.worker.permissions, 'full');
  assert.equal(f.worker.canDelegate, false);
  f.configure('test-model', 'workspace-write');
  const disk = f.cli('doctor', 'configs').stdout;
  assert.match(disk, /backends.codex.permissions +workspace-write/u);
  assert.match(disk, /restart the server/iu);
  assert.equal(inspect().canDelegate, true);
  assert.match(f.cli('inspect', 'alice').stdout, /Permissions +full\nCan Delegate +yes/u);
  await f.stop();
  const close = await f.start();
  assert.equal(inspect().permissions, 'workspace-write');
  assert.equal(inspect().canDelegate, false);
  assert.equal(f.cli('send', 'alice', 'unverified').stdout, 'unavailable\n');
  assert.equal(
    readFileSync(join(f.alice.workspace, 'sandbox-mode'), 'utf8'),
    'danger-full-access\nworkspace-write\n',
  );
  assert.equal(inspect().sessionId, f.alice.sessionId);
  await close();
  writeFileSync(f.paths.file, '[backends.pi]\nmodel = "test-model"\n');
  const stop = await f.start();
  assert.equal(inspect().permissions, 'restricted');
  assert.equal(inspect().canDelegate, false);
  assert.equal(f.cli('send', 'alice', 'unverified').stdout, 'unavailable\n');
  assert.equal(
    readFileSync(join(f.alice.workspace, 'sandbox-mode'), 'utf8'),
    'danger-full-access\nworkspace-write\nread-only\n',
  );
  await stop();
});

test('a result at a stopped caller does not mean the original input is queued', async (t) => {
  const f = await setup(t);
  const args = ['send', 'alice', 'wait for bob', '--id', 'root'];
  assert.equal(f.cli(...args, '--detach').status, 0);
  await until(() => existsSync(join(f.bob.workspace, 'events')));
  assert.equal(f.cli('stop', 'alice').status, 0);
  writeFileSync(join(f.bob.workspace, 'release'), '');
  const blocked = f.cli(...args, '--json');
  assert.equal(blocked.status, 1, blocked.stderr);
  const result = JSON.parse(blocked.stdout);
  assert.equal(result.reason, 'stopped');
  assert.notEqual(result.head.id, result.message.id);
  const shown = f.cli('show', 'root');
  assert.equal(shown.status, 0);
  for (const text of [blocked.stderr, shown.stdout]) {
    assert.doesNotMatch(text, /queued behind/);
    assert.ok(text.includes(`Waiting on agent "alice" at ${result.head.id}`));
    assert.match(text, /Do not resend/);
    assert.match(text, /inspect -- alice/);
  }
  assert.equal(result.queuedBehindHead, false);
  assert.match(blocked.stderr, /show -- root/);
  assert.doesNotMatch(shown.stdout, /show -- root|Queued Behind Head/);
  assert.equal(f.cli('start', 'alice').status, 0);
  assert.equal((await call<RequestResult>(f.home, '/requests/root?wait')).reply, 'Alice: OK');
  await f.stop();
});

test('a downstream failure identifies the agent by name for send and show', async (t) => {
  const f = await setup(t);
  const response = f.cli('send', 'alice', 'blocked probe', '--id', 'blocked');
  assert.equal(response.status, 1);
  for (const text of [response.stderr, f.cli('show', 'blocked').stdout]) {
    assert.match(text, /Waiting on agent "bob"/);
    assert.match(text, /Do not resend/);
    assert.match(text, /doctor held --agent=bob/);
  }
  const shown = JSON.parse(f.cli('--json', 'show', 'blocked').stdout);
  assert.equal(shown.blockerName, 'bob');
  assert.equal(shown.blocker, f.bob.id);
  await f.stop();
});

test('a downgrade permits waiting for a sibling but prevents further delegation', async (t) => {
  const f = await setup(t);
  assert.equal(f.cli('send', 'alice', 'fanout', '--id', 'fan', '--detach').status, 0);
  await until(() => existsSync(join(f.alice.workspace, 'sent')));
  const shutdown = f.stop();
  await until(() => !existsSync(f.paths.socket));
  writeFileSync(join(f.alice.workspace, 'release'), '');
  await shutdown;
  f.configure('test-model', 'restricted');
  const stop = await f.start();
  const result = await call<RequestResult>(f.home, '/requests/fan?wait');
  assert.equal(result.reply, 'both');
  const prompts = botPrompts(f.alice.workspace);
  assert.equal(prompts.length, 3);
  for (const prompt of prompts.slice(1)) {
    assert.match(prompt, /Aula routes.*reply.*original caller/i);
    assert.match(prompt, /silent.*discarded.*no answer/i);
    assert.match(prompt, /defer.*another result/i);
    assert.doesNotMatch(prompt, /aula send/);
  }
  assert.equal(JSON.parse(f.cli('--json', 'inspect', 'alice').stdout).outstanding, 0);
  await stop();
});

for (const [BACKEND, MODE] of [
  ['pi', 'bash'],
  ['pi', 'full'],
  ['agy', 'full'],
] as const) {
  test(`${BACKEND} ${MODE} delegates through the server and resumes for the result`, async (t) => {
    const f = installation(t);
    const { home, file } = f.paths;
    const executable = join(home, 'fixture.ts');
    copyFileSync(new URL('../agent/provider.ts', import.meta.url), executable);
    chmodSync(executable, 0o700);
    symlinkSync(executable, join(home, BACKEND));
    symlinkSync(resolvePath('src/cli/main.ts'), join(home, 'aula'));
    writeFileSync(file, `[backends.${BACKEND}]\nmodel="test-model"\npermissions="${MODE}"\n`);
    const stop = await f.start();
    for (const name of ['alice', 'bob']) {
      const created = f.cli('--json', 'create', name, '--role', 'bot', '--backend', BACKEND);
      const { workspace } = JSON.parse(created.stdout);
      writeFileSync(join(workspace, 'SOUL.md'), 'Review changes.');
    }
    const sent = f.cli('send', 'alice', 'send probe');
    assert.equal(sent.stdout, 'OK\n', sent.stderr);
    const { workspace } = JSON.parse(f.cli('--json', 'inspect', 'bob').stdout);
    assert.equal(existsSync(join(workspace, 'events')), true);
    await stop();
  });
}
