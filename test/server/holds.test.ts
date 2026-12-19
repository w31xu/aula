import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'vitest';
import { call } from '../../src/cli/client.ts';
import { dropResponse, installation, reviewer } from './fixture.ts';

test('doctor resolves the observed head once without starting stopped agents', async (t) => {
  const f = await reviewer(t);
  const held = () => JSON.parse(f.cli('--json', 'doctor', 'held', '--agent', 'review').stdout);
  const resolve = (messageId: string, revision: number, decision: string) =>
    f.cli('--json', 'doctor', 'resolve', messageId, decision, '--revision', String(revision));
  assert.equal(f.cli('send', 'review', 'exit', '--id', 'broken').status, 1);
  assert.equal(f.cli('send', 'review', 'hello', '--id', 'later').status, 1);
  const [head] = held();
  assert.equal(head.agent.name, 'review');
  assert.equal(head.message.content, 'exit');
  assert.deepEqual(head.decisions, ['retry', 'complete', 'discard']);
  const { id } = head.message;
  assert.equal(JSON.parse(f.cli('--json', 'show', 'later').stdout).head.id, id);
  assert.deepEqual(JSON.parse(f.cli('--json', 'doctor', 'held', '--all').stdout), [head]);
  const text = f.cli('doctor', 'held', '--agent', 'review').stdout;
  assert.match(text, /^Agent +review\nStatus +held\nStage +processing\nReason +handler_failure/u);
  assert.match(text, /external effects/u);
  assert.match(text, /success without a reply/u);
  for (const decision of head.decisions) {
    assert.ok(
      text.includes(
        `aula --home=${f.paths.home} doctor resolve ${id} ${decision} --revision ${head.revision}`,
      ),
    );
  }
  assert.doesNotMatch(text, /reapply/u);
  const invalid = resolve(id, head.revision, 'reapply');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid decision/u);
  assert.ok(invalid.stderr.includes(`aula --home=${f.paths.home} doctor held --all`));
  assert.equal(resolve(id, head.revision + 1, 'discard').status, 1);
  const reset = f.cli('reset', 'review');
  assert.equal(reset.status, 1);
  assert.match(reset.stderr, /unresolved work/u);
  assert.ok(reset.stderr.includes(`aula --home=${f.paths.home} inspect -- review`));
  assert.doesNotMatch(reset.stderr, /outcome unknown/u);
  const stopped = JSON.parse(f.cli('--json', 'inspect', 'review').stdout);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.sessionId, f.agent.sessionId);
  const result = resolve(id, head.revision, 'retry');
  assert.equal(JSON.parse(result.stdout).status, 'pending');
  assert.deepEqual(held(), []);
  assert.equal(f.cli('reset', 'review').status, 1);
  assert.equal(JSON.parse(f.cli('--json', 'inspect', 'review').stdout).status, 'stopped');
  assert.equal(f.cli('start', 'review').status, 0);
  assert.equal(f.cli('send', 'review', 'exit', '--id', 'broken').status, 1);
  const [again] = held();
  assert.equal(again.attempt, 2);
  const stale = resolve(id, head.revision, 'complete');
  assert.equal(stale.status, 1);
  assert.equal(stale.stdout, '');
  assert.match(stale.stderr, /not held at this revision/u);
  assert.match(stale.stderr, /doctor held --all/u);
  assert.doesNotMatch(stale.stderr, /outcome unknown/u);
  await dropResponse(f.paths.socket, `/holds/${id}`, {
    decision: 'complete',
    revision: again.revision,
  });
  assert.equal(resolve(id, again.revision, 'retry').status, 1);
  const completed = JSON.parse(f.cli('--json', 'show', 'broken').stdout);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.reply, null);
  assert.equal(f.cli('send', 'review', 'hello', '--id', 'later').stdout, 'OK\n');
  assert.equal(f.cli('send', 'review', 'exit', '--id', 'another').status, 1);
  const [last] = held();
  assert.equal(resolve(last.message.id, last.revision, 'discard').status, 0);
  const discarded = JSON.parse(f.cli('--json', 'show', 'another').stdout);
  assert.equal(discarded.status, 'discarded');
  assert.equal(discarded.reply, null);
  const events = readFileSync(join(f.agent.workspace, 'events'), 'utf8');
  assert.equal(events.split('turn/start').length - 1, 4);
  await f.stop();
});

test('live turns cannot be resolved', async (t) => {
  const f = await reviewer(t);
  const receipt = await call<{ id: string }>(f.paths.home, '/requests', 'POST', {
    requestId: 'live',
    content: 'paused',
    agentId: f.agent.id,
  });
  assert.deepEqual(JSON.parse(f.cli('--json', 'doctor', 'held', '--all').stdout), []);
  assert.equal(JSON.parse(f.cli('--json', 'show', 'live').stdout).status, 'running');
  await assert.rejects(
    call(f.paths.home, `/holds/${receipt.id}`, 'POST', { revision: 1, decision: 'discard' }),
    /held/,
  );
  writeFileSync(join(f.agent.workspace, 'release'), '');
  await f.stop();
});

test('the CLI never repeats a decision after a lost response', async (t) => {
  const { paths } = installation(t);
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.destroy();
  });
  server.listen(paths.socket);
  await once(server, 'listening');
  t.onTestFinished(() => {
    server.close();
  });
  const child = spawn(
    process.execPath,
    [
      'src/cli/main.ts',
      'doctor',
      'resolve',
      'message',
      'complete',
      '--revision',
      '1',
      '--home',
      paths.home,
    ],
    { timeout: 3000 },
  );
  let diagnostics = '';
  child.stderr.on('data', (chunk) => {
    diagnostics += chunk;
  });
  const [code] = await once(child, 'close');
  assert.match(diagnostics, /outcome unknown/i);
  assert.ok(diagnostics.includes(`aula --home=${paths.home} doctor held --all`));
  assert.equal(code, 1);
  assert.deepEqual(seen, ['POST /holds/message']);
});

test('reapply reports a remaining refusal and delivers once after recovery', async (t) => {
  const f = await reviewer(t);
  assert.equal(f.cli('send', 'review', 'exit').status, 1);
  assert.equal(f.cli('stop', 'review').status, 0);
  await f.stop();
  const db = new DatabaseSync(f.paths.database);
  const output = { id: 'saved', receiver: f.agent.id, content: 'silent', inReplyTo: null };
  db.prepare(
    "UPDATE deliveries SET status='prepared',prepared_output=?,rejection_reason='disabled'",
  ).run(JSON.stringify(output));
  db.close();
  const stop = await f.start();
  const held = () => JSON.parse(f.cli('--json', 'doctor', 'held', '--all').stdout)[0];
  const head = held();
  assert.deepEqual(head.decisions, ['reapply', 'discard']);
  const report = f.cli('doctor', 'held', '--all').stdout;
  assert.match(report, /Status +held\nStage +prepared/u);
  assert.equal(head.status, 'prepared');
  assert.match(report, /Output[\s\S]*silent/u);
  assert.ok(
    report.includes(`doctor resolve ${head.message.id} reapply --revision ${head.revision}`),
  );
  assert.doesNotMatch(report, / (retry|complete) --revision/u);
  const apply = (revision: number) =>
    call(f.paths.home, `/holds/${head.message.id}`, 'POST', { revision, decision: 'reapply' });
  const refused = f.cli(
    'doctor',
    'resolve',
    head.message.id,
    'reapply',
    '--revision',
    String(head.revision),
  );
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /still held/u);
  assert.ok(refused.stderr.includes(`aula --home=${f.paths.home} doctor held --all`));
  assert.equal(refused.stderr.match(/doctor held/gu)?.length, 1);
  const next = held();
  assert.ok(next.revision > head.revision);
  assert.equal(f.cli('start', 'review').status, 0);
  await apply(next.revision);
  await assert.rejects(apply(next.revision), /not held/);
  assert.equal(f.cli('send', 'review', 'hello').stdout, 'OK\n');
  assert.equal(held(), undefined);
  assert.equal(
    readFileSync(join(f.agent.workspace, 'events'), 'utf8').split('turn/start').length - 1,
    3,
  );
  await stop();
});

test('a busy Codex thread is diagnosed before submission and resumes only on retry', async (t) => {
  const f = await reviewer(t);
  const writer = join(f.agent.workspace, 'writer');
  const send = () => f.cli('send', 'review', 'hello', '--id', 'second');
  const show = () => JSON.parse(f.cli('--json', 'show', 'second').stdout);
  assert.equal(f.cli('send', 'review', 'hello').stdout, 'OK\n');
  writeFileSync(writer, '');
  const result = send();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /blocked \(session_in_use\)/);
  assert.equal(show().reason, 'session_in_use');
  assert.equal(JSON.parse(f.cli('--json', 'inspect', 'review').stdout).reason, 'session_in_use');
  await f.stop();
  assert.match(f.stop.logs(), /session_in_use/);
  assert.doesNotMatch(result.stderr + f.stop.logs(), /thread-a|active writer/);
  const stop = await f.start();
  const [head] = JSON.parse(f.cli('--json', 'doctor', 'held', '--all').stdout);
  assert.equal(head.reason, 'session_in_use');
  assert.equal(head.attempt, 1);
  assert.equal(send().status, 1);
  const events = () => readFileSync(join(f.agent.workspace, 'events'), 'utf8').split('\n');
  assert.equal(events().filter((x) => x === 'turn/start').length, 1);
  assert.equal(
    f.cli('doctor', 'resolve', head.message.id, 'retry', '--revision', String(head.revision))
      .status,
    0,
  );
  assert.match(send().stderr, /Review earlier attempts/);
  unlinkSync(writer);
  const next = show().head;
  assert.equal(next.attempt, 2);
  const retry = f.cli('doctor', 'resolve', next.id, 'retry', '--revision', String(next.revision));
  assert.equal(retry.status, 0);
  assert.match(retry.stdout, /Status +pending[\s\S]*Retry queued/u);
  assert.equal(send().stdout, 'OK\n');
  assert.deepEqual(
    events().filter((x) => x.startsWith('thread/')),
    ['thread/start', ...Array(5).fill('thread/resume')],
  );
  assert.equal(events().filter((x) => x === 'turn/start').length, 2);
  writeFileSync(writer, 'thread private-detail already has an active writer');
  const other = f.cli('send', 'review', 'hello');
  assert.match(other.stderr, /blocked \(handler_failure\)/);
  await stop();
  assert.doesNotMatch(other.stderr + stop.logs(), /private-detail/);
});
