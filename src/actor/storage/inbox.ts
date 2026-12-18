import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ActorRef, Outgoing, Receipt } from '../types.ts';
import { transact } from './database.ts';

type Options = {
  behaviorKeys: ReadonlySet<string>;
  mailboxCapacity: number;
  maxContentBytes: number;
};

function accept<T extends ActorRef>(
  db: DatabaseSync,
  key: string,
  args: string,
  write: () => T,
): T {
  return transact(db, () => {
    const row = db.prepare('SELECT arguments, result FROM operations WHERE identity = ?').get(key);
    if (row) {
      if (row.arguments !== args) {
        throw new Error('Operation conflict');
      }
      return Object.freeze(JSON.parse(String(row.result)) as T);
    }
    const result = write();
    db.prepare('INSERT INTO operations (identity, arguments, result) VALUES (?, ?, ?)').run(
      key,
      args,
      JSON.stringify(result),
    );
    return Object.freeze(result);
  });
}

function checkMailbox(db: DatabaseSync, id: string, capacity: number) {
  const actor = db.prepare('SELECT status FROM actors WHERE id = ?').get(id);
  if (!actor) {
    throw new Error('Receiver is unknown');
  }
  if (actor.status !== 'enabled') {
    throw new Error('Receiver is disabled');
  }
  const count = db
    .prepare(`
    SELECT count(*) AS size FROM deliveries
    WHERE actor_id = ? AND status NOT IN ('completed', 'discarded')
  `)
    .get(id);
  if (Number(count?.size) >= capacity) {
    throw new Error('Mailbox is full');
  }
}

function enqueue(
  db: DatabaseSync,
  receiver: string,
  content: string,
  inReplyTo: string | null,
): Receipt {
  const id = randomUUID();
  db.prepare(`
    INSERT INTO messages (id, receiver_id, content, created_at, in_reply_to)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, receiver, content, Date.now(), inReplyTo);
  const row = db
    .prepare(`
    INSERT INTO deliveries (message_id, actor_id, sequence)
    SELECT ?, ?, coalesce(max(sequence), 0) + 1 FROM deliveries WHERE actor_id = ?
    RETURNING sequence
  `)
    .get(id, receiver, receiver);
  return { id, sequence: Number(row?.sequence) };
}

export function createInbox(db: DatabaseSync, options: Options) {
  const { mailboxCapacity, maxContentBytes } = options;
  const behaviorKeys = new Set(options.behaviorKeys);
  for (const limit of [mailboxCapacity, maxContentBytes]) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('Mailbox capacity and content byte limit must be positive integers');
    }
  }

  function spawn(requestId: string, behaviorKey: string): ActorRef {
    const key = JSON.stringify(['external', 'spawn', requestId]);
    return accept(db, key, behaviorKey, () => {
      if (!behaviorKey.isWellFormed() || !behaviorKeys.has(behaviorKey)) {
        throw new Error('Unknown behavior');
      }
      const id = randomUUID();
      db.prepare('INSERT INTO actors (id, behavior_key) VALUES (?, ?)').run(id, behaviorKey);
      return { id };
    });
  }

  function send(requestId: string, message: Outgoing): Receipt {
    const receiver = message.receiver.id;
    const content = message.content;
    const inReplyTo = message.inReplyTo ?? null;
    const key = JSON.stringify(['external', 'send', requestId]);
    return accept(db, key, JSON.stringify([receiver, content, inReplyTo]), () => {
      if (
        !content.isWellFormed() ||
        content.trim().length === 0 ||
        Buffer.byteLength(content) > maxContentBytes
      ) {
        throw new Error('Invalid message content');
      }
      if (inReplyTo !== null && !inReplyTo.isWellFormed()) {
        throw new Error('Invalid reply reference');
      }
      checkMailbox(db, receiver, mailboxCapacity);
      return enqueue(db, receiver, content, inReplyTo);
    });
  }

  return { spawn, send };
}
