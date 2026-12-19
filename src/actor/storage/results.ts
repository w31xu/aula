import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { enqueue } from './messages.ts';

export function outstanding(db: DatabaseSync, id: string) {
  // CROSS JOIN keeps SQLite on unfinished deliveries even with a long message history.
  const row = db
    .prepare(`
    SELECT count(*) AS n FROM deliveries d CROSS JOIN messages m ON m.id=d.message_id
    WHERE d.status NOT IN ('completed','discarded') AND m.local_input IS NOT NULL
      AND CASE WHEN m.outcome IS NULL THEN m.sender_id ELSE m.receiver_id END = ?
  `)
    .get(id);
  return Number(row?.n);
}

export function consumeLate(db: DatabaseSync, input: string) {
  db.prepare(`UPDATE deliveries SET status='completed', revision=revision+1
 WHERE status='pending' AND message_id IN
 (SELECT id FROM messages WHERE local_input=? AND outcome IS NOT NULL)`).run(input);
}

// biome-ignore lint/nursery/useConsistentBooleanName: A predicate name would hide the delivery update.
export function tryDefer(db: DatabaseSync, id: string, localInputId: string) {
  const other = db
    .prepare(
      `SELECT 1 FROM outstanding WHERE local_input=? AND (result_id IS NULL OR result_id<>?) LIMIT 1`,
    )
    .get(localInputId, id);
  if (!other) {
    return false;
  }
  const status = id === localInputId ? 'deferred' : 'completed';
  const updated = db
    .prepare(
      "UPDATE deliveries SET status=?, revision=revision+1 WHERE message_id=? AND status='processing'",
    )
    .run(status, id);
  if (updated.changes !== 1) {
    throw new Error('Expected a processing delivery');
  }
  return true;
}

export function finish(
  db: DatabaseSync,
  id: string,
  status: 'completed' | 'discarded',
  reply: string | null,
): string | undefined {
  const row = db.prepare('SELECT * FROM messages WHERE id=?').get(id);
  const updated = db
    .prepare(`UPDATE deliveries SET status=?, reply=?,revision=revision+1,
 rejection_reason=NULL,prepared_output=NULL WHERE message_id=? AND status IN ('processing','prepared','deferred')`)
    .run(status, reply, id);
  if (!row || updated.changes !== 1) {
    throw new Error('Expected an active delivery');
  }
  consumeLate(db, id);
  if (row.outcome !== null) {
    return finish(db, String(row.local_input), status, reply);
  }
  if (row.local_input === null) {
    return;
  }
  const receiver = String(row.sender_id);
  const localInputId = String(row.local_input);
  const success = reply === null ? 'silent' : 'reply';
  const outcome = status === 'discarded' ? 'discarded' : success;
  enqueue(db, { receiver, content: reply ?? outcome, inReplyTo: id }, randomUUID(), {
    id,
    sender: String(row.receiver_id),
    localInputId,
    outcome,
  });
  const parent = db.prepare('SELECT status FROM deliveries WHERE message_id=?').get(localInputId);
  if (parent?.status === 'completed' || parent?.status === 'discarded') {
    consumeLate(db, localInputId);
    return;
  }
  return receiver;
}
