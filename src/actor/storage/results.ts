import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { enqueue } from './messages.ts';

export function outstanding(db: DatabaseSync, id: string) {
  return Number(db.prepare('SELECT count(*) AS n FROM outstanding WHERE sender_id=?').get(id)?.n);
}

export function consumeLate(db: DatabaseSync, input: string) {
  db.prepare(`UPDATE deliveries SET status='completed', revision=revision+1
 WHERE status='pending' AND message_id IN
 (SELECT id FROM messages WHERE local_input=? AND outcome IS NOT NULL)`).run(input);
}

export function finish(
  db: DatabaseSync,
  id: string,
  status: 'completed' | 'discarded',
  reply: string | null,
) {
  const row = db.prepare('SELECT * FROM messages WHERE id=?').get(id);
  const updated = db
    .prepare(`UPDATE deliveries SET status=?, reply=?,revision=revision+1,
 rejection_reason=NULL,prepared_output=NULL WHERE message_id=? AND status IN ('processing','prepared')`)
    .run(status, reply, id);
  if (!row || updated.changes !== 1) {
    throw new Error('Expected an active delivery');
  }
  consumeLate(db, id);
  if (row.local_input === null || row.outcome !== null) {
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
