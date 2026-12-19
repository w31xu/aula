import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { openDatabase } from '../../src/actor/storage/database.ts';
import { createInbox } from '../../src/actor/storage/inbox.ts';

function databasePath(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'aula-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'actors.db');
}

const OPTIONS = {
  behaviorKeys: new Set(['echo', 'other']),
  mailboxCapacity: 2,
  maxContentBytes: 12,
};

function connect(t: TestContext, path = databasePath(t)) {
  const db = openDatabase(path);
  t.after(() => {
    if (db.isOpen) {
      db.close();
    }
  });
  return { db, ...createInbox(db, OPTIONS) };
}

test('an idle owner excludes another process until killed', { timeout: 10000 }, async (t) => {
  const path = databasePath(t);
  const moduleUrl = new URL('../../src/actor/storage/database.ts', import.meta.url);
  const code = `
    import { openDatabase } from '${moduleUrl.href}';
    const db = openDatabase(process.argv[1]);
    process.send('ready');
    process.on('message', () => db.close());
  `;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', code, path], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(() => {
    owner.kill();
  });
  const exit = once(owner, 'exit');
  const [state] = await Promise.race([once(owner, 'message'), exit]);
  assert.equal(state, 'ready');
  assert.throws(() => openDatabase(path), /locked/);
  owner.kill('SIGKILL');
  await exit;
  connect(t, path);
});

test('reopening preserves immutable receipts, messages and mailbox order', (t) => {
  const path = databasePath(t);
  const first = connect(t, path);
  const receiver = first.spawn('one', 'echo');
  const input = { receiver, content: 'hello', inReplyTo: 'request' };
  const receipt = first.send('one', input);
  assert.ok(Object.isFrozen(receiver));
  assert.ok(Object.isFrozen(receipt));
  input.content = 'changed';
  first.db.close();

  const next = connect(t, path);
  assert.deepEqual(next.spawn('one', 'echo'), receiver);
  assert.deepEqual(next.send('one', { ...input, content: 'hello' }), receipt);
  const second = next.send('two', input);
  assert.equal(receipt.sequence, 1);
  assert.equal(second.sequence, 2);
  assert.notEqual(receipt.id, second.id);
  const rows = next.db
    .prepare(`
    SELECT content, sender_id AS senderId, in_reply_to AS inReplyTo, status FROM messages
    JOIN deliveries ON messages.id = deliveries.message_id ORDER BY sequence
  `)
    .all();
  assert.deepEqual(
    rows.map((row) => ({ ...row })),
    [
      { content: 'hello', senderId: null, inReplyTo: 'request', status: 'pending' },
      { content: 'changed', senderId: null, inReplyTo: 'request', status: 'pending' },
    ],
  );
});

test('checks committed operations before admission and rejects conflicts', (t) => {
  const { db, spawn: register, send } = connect(t);
  const receiver = register('a', 'echo');
  const message = { receiver, content: 'hi' };
  assert.throws(() => register('a', 'other'), /conflict/);
  assert.throws(() => register('b', 'missing'), /behavior/);
  const receipt = send('a', message);
  send('b', message);
  assert.deepEqual(send('a', message), receipt);
  assert.throws(() => send('a', { ...message, inReplyTo: 'x' }), /conflict/);
  assert.throws(() => send('c', message), /full/);
  db.exec("UPDATE actors SET status = 'stopped'");
  assert.deepEqual(send('a', message), receipt);
  assert.throws(() => send('c', message), /disabled/);
  const other = register('b', 'other');
  assert.equal(send('c', { ...message, receiver: other }).sequence, 1);
});

test('rejects invalid content and unknown receivers without consuming the key', (t) => {
  const inbox = connect(t);
  const receiver = inbox.spawn('a', 'echo');
  for (const content of ['  ', '🚀🚀🚀🚀']) {
    assert.throws(() => inbox.send('a', { receiver, content }), /content/);
  }
  assert.throws(() => inbox.send('a', { receiver: { id: 'missing' }, content: 'a' }), /unknown/);
  assert.equal(inbox.send('a', { receiver, content: '🚀🚀🚀' }).sequence, 1);
});

test('a failed operation record rolls back the entire spawn or send', (t) => {
  const inbox = connect(t);
  const receiver = inbox.spawn('a', 'echo');
  inbox.db.exec(`CREATE TEMP TRIGGER fail BEFORE INSERT ON operations
    BEGIN SELECT RAISE(ABORT, 'injected'); END`);
  assert.throws(() => inbox.spawn('b', 'echo'), /injected/);
  assert.throws(() => inbox.send('a', { receiver, content: 'hi' }), /injected/);
  for (const table of ['actors', 'messages', 'deliveries', 'operations']) {
    const row = inbox.db.prepare(`SELECT count(*) AS n FROM ${table}`).get();
    assert.equal(row?.n, ['actors', 'operations'].includes(table) ? 1 : 0);
  }
  inbox.db.exec('DROP TRIGGER fail');
  assert.equal(inbox.send('a', { receiver, content: 'hi' }).sequence, 1);
});

test('rejects limits that cannot bound mailbox size or content', (t) => {
  const { db } = connect(t);
  for (const limit of [Number.NaN, Infinity, 0, -1, 1.5]) {
    assert.throws(() => createInbox(db, { ...OPTIONS, mailboxCapacity: limit }), RangeError);
    assert.throws(() => createInbox(db, { ...OPTIONS, maxContentBytes: limit }), RangeError);
  }
});

test('a reopened database remains exclusive after a rejected request', (t) => {
  const path = databasePath(t);
  connect(t, path).db.close();
  const inbox = connect(t, path);
  assert.throws(() => inbox.spawn('a', 'missing'), /behavior/);
  assert.throws(() => openDatabase(path), /locked/);
});

test('durable storage requires a file', () => {
  for (const path of ['', ':memory:']) {
    assert.throws(() => openDatabase(path), /file/);
  }
});

test('rejects unpaired surrogates before SQLite can replace them', (t) => {
  const inbox = connect(t);
  const registry = createInbox(inbox.db, { ...OPTIONS, behaviorKeys: new Set(['\ud800']) });
  assert.throws(() => registry.spawn('actor', '\ud800'), /behavior/);
  const receiver = inbox.spawn('actor', 'echo');
  for (const invalid of ['a\ud800b', '\udc00']) {
    assert.throws(() => inbox.send('input', { receiver, content: invalid }), /content/);
    assert.throws(
      () => inbox.send('input', { receiver, content: 'ok', inReplyTo: invalid }),
      /reply/i,
    );
  }
  const content = 'a🚀b';
  const result = inbox.send('input', { receiver, content });
  assert.equal(result.sequence, 1);
  assert.equal(inbox.db.prepare('SELECT content FROM messages').get()?.content, content);
});

test('opening a pre-reply database preserves existing requests and receipts', (t) => {
  const path = databasePath(t);
  const initial = connect(t, path);
  const receiver = initial.spawn('agent', 'echo');
  const input = { receiver, content: 'check' };
  const receipt = initial.send('request', input);
  initial.db.exec('ALTER TABLE deliveries DROP COLUMN reply');
  initial.db.close();
  const restored = connect(t, path);
  assert.deepEqual(restored.send('request', input), receipt);
  const request = restored.request('request');
  assert.equal(request?.message.id, receipt.id);
  assert.equal(request?.status, 'pending');
  assert.equal(request?.reply, null);
});
