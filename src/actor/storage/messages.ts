import type { DatabaseSync } from 'node:sqlite';
import { InvalidMessageError } from '../../failure.ts';
import type { ActorRef, Outgoing, Receipt } from '../types.ts';

export type Envelope = { receiver: string; content: string; inReplyTo: string | null };

export function snapshot(message: Outgoing): Envelope {
  const receiver = message.receiver.id;
  if (typeof receiver !== 'string') {
    throw new Error('Invalid receiver');
  }
  return { receiver, content: message.content, inReplyTo: message.inReplyTo ?? null };
}

export function validateContent(content: string, maxContentBytes: number) {
  if (
    typeof content !== 'string' ||
    !content.isWellFormed() ||
    content.trim().length === 0 ||
    Buffer.byteLength(content) > maxContentBytes
  ) {
    throw new InvalidMessageError('Invalid message content');
  }
}

export function validate({ content, inReplyTo }: Envelope, maxContentBytes: number) {
  validateContent(content, maxContentBytes);
  if (inReplyTo !== null && (typeof inReplyTo !== 'string' || !inReplyTo.isWellFormed())) {
    throw new Error('Invalid reply reference');
  }
}

export function recordOperation(db: DatabaseSync, key: string, args: string, result: ActorRef) {
  db.prepare('INSERT INTO operations (identity, arguments, result) VALUES (?, ?, ?)').run(
    key,
    args,
    JSON.stringify(result),
  );
}

export function refusal(db: DatabaseSync, id: string, capacity: number) {
  const actor = db.prepare('SELECT status FROM actors WHERE id = ?').get(id);
  if (!actor) {
    return 'unknown';
  }
  if (actor.status !== 'enabled') {
    return 'disabled';
  }
  const count = db
    .prepare(`
    SELECT count(*) AS size FROM deliveries JOIN messages ON id=message_id
    WHERE outcome IS NULL AND actor_id = ? AND status NOT IN ('completed', 'discarded','deferred')
  `)
    .get(id);
  if (Number(count?.size) >= capacity) {
    return 'full';
  }
  return null;
}

export function enqueue(
  db: DatabaseSync,
  envelope: Envelope,
  id: string,
  input?: { id: string; sender: string; localInputId?: string; outcome?: string },
): Receipt {
  const { receiver, content, inReplyTo } = envelope;
  db.prepare(`
    INSERT INTO messages (id, receiver_id, content, created_at, in_reply_to, sender_id, causation_id,local_input,outcome)
    VALUES (?, ?, ?, ?, ?, ?, ?,?,?)
  `).run(
    id,
    receiver,
    content,
    Date.now(),
    inReplyTo,
    input?.sender ?? null,
    input?.id ?? null,
    input?.localInputId ?? null,
    input?.outcome ?? null,
  );
  const row = db
    .prepare(`
    INSERT INTO deliveries (message_id, actor_id, sequence)
    SELECT ?, ?, coalesce(max(sequence), 0) + 1 FROM deliveries WHERE actor_id = ?
    RETURNING sequence
  `)
    .get(id, receiver, receiver);
  return { id, sequence: Number(row?.sequence) };
}
