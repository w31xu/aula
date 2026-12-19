import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { installation } from './server/fixture.ts';

test('a local server owns the installation and recovers a stale socket', {
  timeout: 15000,
}, async (t) => {
  const f = installation(t);
  const stop = await f.start();
  assert.equal(statSync(f.paths.socket).mode & 0o777, 0o600);
  assert.equal(f.rejected().status, 1);
  writeFileSync(f.paths.file, 'invalid');
  const list = f.cli('--json', 'list', '--all');
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout), []);
  f.configure();
  await stop('SIGKILL');
  const attempts = await Promise.allSettled([f.start(), f.start()]);
  const winners = attempts.filter((item) => item.status === 'fulfilled');
  assert.equal(winners.length, 1);
  const winner = winners[0];
  assert.ok(winner);
  assert.equal(f.cli('list', '--all').status, 0);
  assert.equal((await winner.value('SIGINT'))[0], 0);
  assert.equal(f.cli('list', '--all').status, 1);
});

test('startup leaves other files and live sockets untouched', async (t) => {
  const f = installation(t);
  const socket = createServer((client) => client.end());
  socket.listen(f.paths.socket);
  await once(socket, 'listening');
  try {
    assert.equal(f.rejected().status, 1);
    assert.ok(statSync(f.paths.socket).isSocket());
  } finally {
    socket.close();
  }
  writeFileSync(f.paths.socket, 'preserve');
  assert.equal(f.rejected().status, 1);
  assert.equal(readFileSync(f.paths.socket, 'utf8'), 'preserve');
});

test('validation precedes database initialization and server help works offline', (t) => {
  const f = installation(t);
  writeFileSync(f.paths.file, 'invalid');
  assert.equal(f.rejected().status, 1);
  assert.throws(() => statSync(f.paths.database), { code: 'ENOENT' });
  assert.match(f.cli('list', '--help').stdout, /--all/);
});

test('startup rejects empty and non-private homes before opening storage', (t) => {
  const f = installation(t);
  const empty = spawnSync(process.execPath, ['src/main.ts', '--home', ''], { encoding: 'utf8' });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /--home/);
  chmodSync(f.paths.home, 0o755);
  const exposed = f.rejected();
  assert.equal(exposed.status, 1);
  assert.match(exposed.stderr, /chmod 700/);
  assert.throws(() => statSync(f.paths.database), { code: 'ENOENT' });
});
