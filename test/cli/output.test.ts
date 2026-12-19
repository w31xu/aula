import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { installation, reviewer } from '../server/fixture.ts';

test('default output is readable and --json keeps structured results', async (t) => {
  const f = await reviewer(t);
  const list = f.cli('list', '--all');
  assert.match(list.stdout, /NAME\s+BACKEND\s+STATUS\s+REASON/);
  assert.match(list.stdout, /review\s+codex\s+enabled\s+-/);
  const rows = JSON.parse(f.cli('--json', 'list', '--all').stdout);
  assert.equal(rows[0].id, f.agent.id);
  assert.match(f.cli('inspect', 'review').stdout, /Session ID\s+/);
  assert.match(f.cli('doctor', 'configs').stdout, /runtime\.concurrency\s+1\s+default/);
  assert.match(f.cli('doctor', 'held', '--all').stdout, /No held messages/);
  const result = f.cli('send', 'review', 'hello', '--id', 'one', '--json');
  assert.equal(JSON.parse(result.stdout).reply, 'OK');
  const detached = f.cli('send', 'review', 'hello', '--detach', '--json');
  assert.equal(JSON.parse(detached.stdout).status, 'accepted');
  assert.match(f.cli('show', '--agent', 'review').stdout, /REQUEST ID\s+SUBMITTED\s+STATUS/);
  assert.match(f.cli('show', 'one').stdout, /Reply\s+OK/);
  await f.stop();
});

test('send separates blocked, queued and rejected requests and points at the actual head', async (t) => {
  const f = await reviewer(t);
  assert.equal(f.cli('send', 'review', 'hello').status, 0);
  writeFileSync(join(f.paths.home, 'writer'), '');
  const blocked = f.cli('send', 'review', 'hello', '--id', 'busy');
  assert.match(blocked.stderr, /Request accepted/);
  assert.match(blocked.stderr, /Do not resend/);
  const [head] = JSON.parse(f.cli('doctor', 'held', '--all', '--json').stdout);
  const command = `doctor resolve ${head.message.id} retry --revision ${head.revision}`;
  assert.ok(blocked.stderr.includes(command));
  assert.ok(blocked.stderr.includes(f.paths.home));
  assert.match(f.cli('list', '--all').stdout, /session_in_use/);
  assert.ok(f.cli('doctor', 'held', '--all').stdout.includes(command));
  assert.ok(f.cli('show', 'busy').stdout.includes(command));
  const queued = f.cli('send', 'review', 'hello', '--id', 'later', '--json');
  assert.equal(queued.status, 1);
  assert.match(queued.stderr, /queued behind/);
  assert.ok(queued.stderr.includes(command));
  assert.equal(JSON.parse(queued.stdout).requestId, 'later');
  const rejected = f.cli('send', 'review', 'changed', '--id', 'busy');
  assert.match(rejected.stderr, /Request rejected/);
  assert.doesNotMatch(rejected.stderr, /accepted|retry/);
  await f.stop();
});

for (const PHASE of ['submission', 'polling']) {
  test(`a disconnect during ${PHASE} never resubmits or guesses the outcome`, async (t) => {
    const { paths } = installation(t);
    let submissions = 0;
    const server = createServer((req, res) => {
      if (req.url === '/agents') {
        res.end('[{"id":"a","name":"review"}]');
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
    t.after(() => {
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
