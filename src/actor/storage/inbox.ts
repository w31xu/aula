import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ConflictError } from '../../failure.ts';
import type { ActorRef, Message, Outgoing, Receipt } from '../types.ts';
import { transact } from './database.ts';
import { readMessage } from './deliveries.ts';
import { enqueue, recordOperation, refusal, snapshot, validate } from './messages.ts';
import { outstanding } from './results.ts';

type Options = {
  behaviorKeys: ReadonlySet<string>;
  mailboxCapacity: number;
  maxContentBytes: number;
  isDraining?: () => boolean;
  onSend?: (receiver: string) => void;
};

function accept<T extends ActorRef>(
  db: DatabaseSync,
  key: string,
  args: string,
  write: () => T,
): T {
  const row = db.prepare('SELECT arguments, result FROM operations WHERE identity = ?').get(key);
  if (row) {
    if (row.arguments !== args) {
      throw new ConflictError('Operation conflict');
    }
    return Object.freeze(JSON.parse(String(row.result)) as T);
  }
  return transact(db, () => {
    const result = write();
    recordOperation(db, key, args, result);
    return Object.freeze(result);
  });
}

function identity(kind: string, key: string, input?: Pick<Message, 'id'>) {
  return JSON.stringify(input ? ['internal', input.id, kind, key] : ['external', kind, key]);
}

function reserve(
  db: DatabaseSync,
  input: Message,
  envelope: ReturnType<typeof snapshot>,
  limit: number,
) {
  if (envelope.inReplyTo !== null || input.receiver.id === envelope.receiver) {
    throw new ConflictError('Invalid collaboration request');
  }
  if (outstanding(db, input.receiver.id) >= limit) {
    throw new ConflictError('No result capacity');
  }
  return input.outcome ? String(input.localInputId) : input.id;
}

export function createInbox(db: DatabaseSync, options: Options) {
  const { mailboxCapacity, maxContentBytes } = options;
  const behaviorKeys = new Set(options.behaviorKeys);
  for (const limit of [mailboxCapacity, maxContentBytes]) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('Mailbox capacity and content byte limit must be positive integers');
    }
  }

  function checkAdmission(input?: Message) {
    if (!input && options.isDraining?.() === true) {
      throw new Error('Runtime is closed to new requests');
    }
  }

  function spawn(requestId: string, behaviorKey: string, input?: Message): ActorRef {
    const key = identity('spawn', requestId, input);
    const id = randomUUID();
    return accept(db, key, behaviorKey, () => {
      checkAdmission(input);
      if (!behaviorKey.isWellFormed() || !behaviorKeys.has(behaviorKey)) {
        throw new Error('Unknown behavior');
      }
      db.prepare('INSERT INTO actors (id, behavior_key) VALUES (?, ?)').run(id, behaviorKey);
      return { id };
    });
  }

  function send(requestId: string, message: Outgoing, input?: Message, isRequest = false): Receipt {
    const envelope = snapshot(message);
    const { receiver, content, inReplyTo } = envelope;
    const key = identity(isRequest ? 'request' : 'send', requestId, input);
    const id = randomUUID();
    const receipt = accept(db, key, JSON.stringify([receiver, content, inReplyTo]), () => {
      checkAdmission(input);
      validate(envelope, maxContentBytes);
      const reason = refusal(db, receiver, mailboxCapacity);
      if (reason) {
        throw new ConflictError(`Mailbox is ${reason}`);
      }
      const cause = input && { id: input.id, sender: input.receiver.id };
      if (input && isRequest) {
        const localInputId = reserve(db, input, envelope, mailboxCapacity);
        return enqueue(db, envelope, id, { id: input.id, sender: input.receiver.id, localInputId });
      }
      return enqueue(db, envelope, id, cause);
    });
    options.onSend?.(receiver);
    return receipt;
  }

  return { spawn, send, ...queries(db) };
}

function queries(db: DatabaseSync) {
  function request(requestId: string) {
    const row = db
      .prepare(`
      SELECT message_id, status, reply,revision,attempt FROM operations
      JOIN deliveries ON message_id = json_extract(result, '$.id')
      WHERE identity = ?
    `)
      .get(identity('send', requestId));
    if (!row) {
      return;
    }
    return {
      message: readMessage(db, String(row.message_id)),
      revision: Number(row.revision),
      attempt: Number(row.attempt),
      status: String(row.status),
      reply: row.reply === null ? null : String(row.reply),
    };
  }

  function recent(actorId: string, limit: number) {
    return db
      .prepare(`
      SELECT json_extract(identity,'$[2]') AS request_id FROM operations
      JOIN deliveries ON message_id=json_extract(result,'$.id')
      WHERE actor_id=? AND json_extract(identity,'$[0]')='external'
      AND json_extract(identity,'$[1]')='send'
      ORDER BY sequence DESC LIMIT ?
    `)
      .all(actorId, limit)
      .map((row) => String(row.request_id));
  }
  function dependencies(input: string) {
    return db
      .prepare(`SELECT d.actor_id,d.message_id,d.status,d.attempt,d.revision
      FROM outstanding o JOIN deliveries d ON d.message_id=coalesce(o.result_id,o.id)
      WHERE o.local_input=? ORDER BY d.rowid`)
      .all(input)
      .map((row) => ({
        actorId: String(row.actor_id),
        id: String(row.message_id),
        status: String(row.status),
        revision: Number(row.revision),
        attempt: Number(row.attempt),
      }));
  }
  function hasRequest(inputId: string, key: string) {
    const op = identity('request', key, { id: inputId });
    return Boolean(db.prepare('SELECT 1 FROM operations WHERE identity=?').get(op));
  }
  return { request, recent, dependencies, hasRequest };
}
