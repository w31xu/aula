import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'vitest';
import { installation, reviewer } from '../server/fixture.ts';

test('default output is readable and --json keeps structured results', async (t) => {
  const f = await reviewer(t);
  const list = f.cli('list', '--all');
  assert.match(list.stdout, /^NAME\s+ROLE\s+BACKEND\s+STATUS\nreview\s+bot\s+codex\s+enabled\n$/u);
  assert.equal(f.cli('list', '--workers').stdout, 'No matching agents.\n');
  assert.equal(f.cli('show', '--agent', 'review').stdout, 'No requests.\n');
  assert.deepEqual(JSON.parse(f.cli('list', '--workers', '--json').stdout), []);
  const rows = JSON.parse(f.cli('--json', 'list', '--all').stdout);
  assert.equal(rows[0].id, f.agent.id);
  const inspected = f.cli('inspect', 'review').stdout;
  assert.match(inspected, /^Name +review\nRole +bot\nStatus +enabled\nWorkers +none/mu);
  assert.match(inspected, /Ordinary Inputs +0\/100\nOutstanding Results +0\/100/u);
  assert.doesNotMatch(inspected, /Description|Reason|Instructions/);
  assert.ok(inspected.indexOf('Agent ID') > inspected.indexOf('Workspace'));
  assert.ok(inspected.includes(f.agent.sessionId));
  assert.match(f.cli('doctor', 'configs').stdout, /runtime\.concurrency\s+1\s+default/);
  assert.match(f.cli('doctor', 'held', '--all').stdout, /No held messages/);
  const result = f.cli('send', 'review', 'hello', '--id', 'one', '--json');
  assert.equal(JSON.parse(result.stdout).reply, 'OK');
  const detached = f.cli('send', 'review', 'hello', '--detach', '--json');
  assert.equal(JSON.parse(detached.stdout).status, 'accepted');
  assert.match(f.cli('show', '--agent', 'review').stdout, /REQUEST ID\s+SUBMITTED\s+STATUS/);
  const shown = f.cli('show', 'one').stdout;
  assert.match(shown, /^Request ID +one\nStatus +completed/u);
  assert.match(shown, /Input +hello\nReply +OK/u);
  assert.doesNotMatch(shown, /Message|Receiver|Sender|Revision/);
  const json = JSON.parse(f.cli('show', 'one', '--json').stdout);
  assert.equal(json.message.receiver.id, f.agent.id);
  assert.ok(!shown.includes(json.message.id));
  await f.stop();
});

test('agent names remain distinct from missing links and list separators', async (t) => {
  const f = installation(t);
  const stop = await f.start();
  const inspect = (name: string) => f.cli('inspect', name).stdout;
  f.cli('create', 'unlinked', '--role', 'bot', '--backend', 'codex');
  for (const name of ['none', 'one, two']) {
    f.cli('create', name, '--role', 'worker', '--backend', 'codex', '--workspace', '.');
    assert.match(inspect(name), /Bot +unlinked/u);
    assert.equal(f.cli('link', name, '--to', 'unlinked').status, 0);
  }
  assert.match(inspect('none'), /Bot +"unlinked"/u);
  assert.match(inspect('unlinked'), /Workers +"none", "one, two"/u);
  assert.match(f.cli('list', '--all').stdout, /"none" +worker +"unlinked"/u);
  assert.equal(JSON.parse(f.cli('inspect', 'none', '--json').stdout).bot, 'unlinked');
  await stop();
});

test('send separates blocked, queued and rejected requests and points at the actual head', async (t) => {
  const f = await reviewer(t);
  assert.equal(f.cli('send', 'review', 'hello').status, 0);
  writeFileSync(join(f.agent.workspace, 'writer'), '');
  const blocked = f.cli('send', 'review', 'hello', '--id', 'busy');
  assert.match(blocked.stderr, /Request accepted/);
  assert.match(blocked.stderr, /Do not resend/);
  const [head] = JSON.parse(f.cli('doctor', 'held', '--all', '--json').stdout);
  const command = `doctor resolve ${head.message.id} retry --revision ${head.revision}`;
  assert.ok(blocked.stderr.includes(command));
  assert.ok(blocked.stderr.includes(f.paths.home));
  assert.match(f.cli('list', '--all').stdout, /session_in_use/);
  assert.ok(f.cli('doctor', 'held', '--all').stdout.includes(command));
  const shown = f.cli('show', 'busy').stdout;
  assert.ok(shown.includes(command));
  assert.match(shown, /Status +blocked\nReason +session_in_use/u);
  assert.doesNotMatch(shown, /Revision|Attempt|Receiver|Blocker|Reply/);
  assert.ok(!shown.includes(f.agent.id));
  assert.match(shown, /inspect -- review/);
  assert.doesNotMatch(shown, /inspect NAME|show -- busy/);
  const queued = f.cli('send', 'review', 'hello', '--id', 'later', '--json');
  assert.equal(queued.status, 1);
  for (const text of [queued.stderr, f.cli('show', 'later').stdout]) {
    assert.ok(text.includes(`queued behind ${head.message.id}`));
    assert.match(text, /Do not resend/);
  }
  assert.ok(queued.stderr.includes(command));
  assert.equal(JSON.parse(queued.stdout).requestId, 'later');
  unlinkSync(join(f.agent.workspace, 'writer'));
  for (const text of [
    blocked.stderr,
    queued.stderr,
    f.cli('show', 'later').stdout,
    f.cli('doctor', 'held', '--all').stdout,
  ]) {
    assert.match(text, /last attempt/i);
    assert.match(text, /no prompt was sent on that attempt/i);
    assert.ok(text.includes(command));
    assert.doesNotMatch(text, /thread-a/);
  }
  for (const text of [f.cli('list', '--all').stdout, f.cli('inspect', 'review').stdout]) {
    assert.match(text, /session_in_use .*last attempt/i);
  }
  assert.match(blocked.stderr, /inspect -- review/);
  assert.match(blocked.stderr, /show -- busy/);
  assert.match(queued.stderr, /show -- later/);
  const saved = JSON.parse(f.cli('--json', 'show', 'later').stdout);
  assert.equal(saved.queuedBehindHead, true);
  assert.equal(saved.reason, 'session_in_use');
  assert.equal(saved.head.id, head.message.id);
  const rejected = f.cli('send', 'review', 'changed', '--id', 'busy');
  assert.match(rejected.stderr, /Request rejected/);
  assert.doesNotMatch(rejected.stderr, /accepted|retry/);
  await f.stop();
});

test('an unreachable installation points to the server and home before submission', (t) => {
  const f = installation(t);
  for (const args of [
    ['list', '--all'],
    ['send', 'alice', 'hello', '--id', 'unused'],
  ]) {
    if (args[0] === 'send') {
      writeFileSync(f.paths.socket, '');
    }
    const result = f.cli('--json', ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /server.*--home/iu);
    assert.ok(result.stderr.includes(f.paths.home));
    assert.doesNotMatch(result.stderr, /unused|accepted|unknown|ENOENT|ECONNREFUSED|ENOTSOCK/iu);
  }
});

for (const PHASE of ['submission', 'polling']) {
  test(`a disconnect during ${PHASE} never resubmits or guesses the outcome`, async (t) => {
    const { paths } = installation(t);
    let submissions = 0;
    const server = createServer((req, res) => {
      if (req.url === '/agents') {
        res.end('[{"id":"a","name":"review","role":"bot"}]');
        return;
      }
      if (req.method === 'POST') {
        submissions++;
        if (PHASE === 'polling') {
          res.end('{"id":"received"}');
          return;
        }
      }
      res.destroy();
    });
    server.listen(paths.socket);
    await once(server, 'listening');
    t.onTestFinished(() => {
      server.close();
    });
    const child = spawn(
      process.execPath,
      ['src/cli/main.ts', '--home', paths.home, 'send', 'review', 'test', '--id', 'a b'],
      { timeout: 4000 },
    );
    let diagnostics = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      diagnostics += chunk;
    });
    const [code] = await once(child, 'close');
    assert.equal(code, 1);
    assert.equal(submissions, 1);
    assert.match(
      diagnostics,
      PHASE === 'polling' ? /Request accepted\. Result unavailable/ : /Acceptance unknown/,
    );
    assert.match(diagnostics, /show -- 'a b'/);
    assert.doesNotMatch(diagnostics, /rejected/);
  });
}

test('inspect identifies a bound Codex thread without opening it', async (t) => {
  const f = await reviewer(t);
  const inspect = () => f.cli('inspect', 'review').stdout;
  const details = () => JSON.parse(f.cli('--json', 'inspect', 'review').stdout);
  assert.equal(details().backendSessionId, undefined);
  assert.equal(details().backendSessionBound, false);
  assert.match(inspect(), /Backend Session +unbound/u);
  assert.equal(f.cli('send', 'review', 'hello', '--id', 'one').status, 0);
  const result = details();
  assert.equal(result.sessionId, f.agent.sessionId);
  assert.equal(result.backendSessionId, 'thread-a');
  assert.equal(result.backendSessionBound, true);
  assert.match(inspect(), /Backend Session +bound/u);
  const stopped = JSON.parse(f.cli('--json', 'stop', 'review').stdout);
  assert.deepEqual(stopped, { ...result, status: 'stopped' });
  assert.deepEqual(details(), stopped);
  assert.deepEqual(JSON.parse(f.cli('--json', 'start', 'review').stdout), result);
  await f.stop();
  const stop = await f.start();
  assert.deepEqual(details(), result);
  const output = inspect();
  assert.match(output, /Aula Session ID\s+/);
  assert.match(output.trimEnd(), /Backend Session ID\s+thread-a$/);
  assert.doesNotMatch(f.cli('--json', 'list', '--all').stdout, /thread-a/);
  assert.doesNotMatch(f.cli('show', 'one').stdout, /thread-a/);
  assert.doesNotMatch(readFileSync(join(f.agent.workspace, 'events'), 'utf8'), /thread\/resume/);
  assert.equal(f.cli('reset', 'review').status, 0);
  assert.equal(details().backendSessionId, undefined);
  assert.equal(details().backendSessionBound, false);
  assert.match(inspect(), /Backend Session +unbound/u);
  assert.doesNotMatch(inspect(), /thread-a|Backend Session ID/);
  await stop();
});

test('request text preserves line breaks and escapes terminal controls', async (t) => {
  const f = await reviewer(t);
  const input = 'First "line"\nSecond\x1b[31m';
  const sent = f.cli('send', 'review', input, '--id', 'silent');
  assert.equal(sent.status, 0, sent.stderr);
  const shown = f.cli('show', 'silent');
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(shown.stdout.includes('First "line"\n'));
  assert.ok(shown.stdout.includes('Second\\u001b[31m'));
  assert.ok(!shown.stdout.includes('\x1b'));
  assert.match(shown.stdout, /Outcome +silent/u);
  const saved = JSON.parse(f.cli('show', 'silent', '--json').stdout);
  assert.equal(saved.message.content, input);
  assert.equal(saved.reply, null);
  await f.stop();
});
