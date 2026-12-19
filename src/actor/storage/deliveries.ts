import type { DatabaseSync } from 'node:sqlite';
import type { Message } from '../types.ts';
import { transact } from './database.ts';
import { finish, tryDefer } from './results.ts';

export function readMessage(db: DatabaseSync, id: string) {
  const row = db
    .prepare(
      'SELECT m.*,p.content AS original FROM messages m LEFT JOIN messages p ON p.id=m.local_input AND m.outcome IS NOT NULL WHERE m.id = ?',
    )
    .get(id);
  if (!row) {
    throw new Error('Missing message for delivery');
  }
  const message: Message = Object.freeze({
    id: String(row.id),
    receiver: Object.freeze({ id: String(row.receiver_id) }),
    sender: row.sender_id === null ? null : Object.freeze({ id: String(row.sender_id) }),
    content: String(row.content),
    createdAt: Number(row.created_at),
    ...(row.local_input === null ? {} : { localInputId: String(row.local_input) }),
    ...(row.original === null ? {} : { originalContent: String(row.original) }),
    ...(row.outcome === null ? {} : { outcome: row.outcome as NonNullable<Message['outcome']> }),
    ...(row.causation_id === null ? {} : { causationId: String(row.causation_id) }),
    ...(row.in_reply_to === null ? {} : { inReplyTo: String(row.in_reply_to) }),
  });
  return message;
}

export function createDeliveries(db: DatabaseSync) {
  const head = db.prepare(`
    SELECT a.behavior_key, d.status, d.message_id
    FROM deliveries d JOIN actors a ON a.id = d.actor_id
    WHERE d.actor_id = ? AND a.status = 'enabled'
      AND d.status NOT IN ('completed', 'discarded','deferred')
    ORDER BY d.sequence LIMIT 1
  `);
  const claim = db.prepare(`
    UPDATE deliveries SET status = 'processing', attempt = attempt + 1, revision = revision + 1
    WHERE message_id = ? AND status = 'pending'
      AND EXISTS (SELECT 1 FROM actors WHERE id = deliveries.actor_id AND status = 'enabled')
    RETURNING attempt
  `);
  function pending(actorId: string) {
    const delivery = head.get(actorId);
    if (delivery?.status !== 'pending') {
      return;
    }
    const message = readMessage(db, String(delivery.message_id));
    return { message, behaviorKey: String(delivery.behavior_key) };
  }

  return {
    pending,
    isReady(id: string) {
      return head.get(id)?.status === 'pending';
    },
    candidates() {
      return db
        .prepare("SELECT DISTINCT actor_id FROM deliveries WHERE status = 'pending'")
        .all()
        .map((row) => String(row.actor_id));
    },
    claim(id: string) {
      const row = transact(db, () => claim.get(id));
      return row ? Number(row.attempt) : undefined;
    },
    hold(message: Message, reason: string) {
      transact(db, () =>
        db
          .prepare(`UPDATE deliveries SET rejection_reason=?, revision=revision+1
        WHERE message_id=? AND status='processing'`)
          .run(reason, message.id),
      );
    },
    defer(message: Message) {
      return transact(db, () =>
        tryDefer(db, message.id, message.outcome ? String(message.localInputId) : message.id),
      );
    },
    acknowledge(id: string, reply: string | null) {
      return transact(db, () => finish(db, id, 'completed', reply));
    },
  };
}
