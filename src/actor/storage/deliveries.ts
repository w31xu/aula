import type { DatabaseSync } from 'node:sqlite';
import type { Message } from '../types.ts';

export function createDeliveries(db: DatabaseSync) {
  const head = db.prepare(`
    SELECT a.behavior_key, d.status, d.message_id
    FROM deliveries d JOIN actors a ON a.id = d.actor_id
    WHERE d.actor_id = ? AND a.status = 'enabled'
      AND d.status NOT IN ('completed', 'discarded')
    ORDER BY d.sequence LIMIT 1
  `);
  const read = db.prepare('SELECT * FROM messages WHERE id = ?');
  const claim = db.prepare(`
    UPDATE deliveries SET status = 'processing', attempt = attempt + 1, revision = revision + 1
    WHERE message_id = ? AND status = 'pending'
  `);
  const complete = db.prepare(`
    UPDATE deliveries SET status = 'completed', revision = revision + 1
    WHERE message_id = ? AND status = 'processing'
  `);

  function pending(actorId: string) {
    const delivery = head.get(actorId);
    if (delivery?.status !== 'pending') {
      return;
    }
    const row = read.get(String(delivery.message_id));
    if (!row) {
      throw new Error('Missing message for delivery');
    }
    const message: Message = Object.freeze({
      id: String(row.id),
      receiver: Object.freeze({ id: actorId }),
      sender: row.sender_id === null ? null : Object.freeze({ id: String(row.sender_id) }),
      content: String(row.content),
      createdAt: Number(row.created_at),
      ...(row.causation_id === null ? {} : { causationId: String(row.causation_id) }),
      ...(row.in_reply_to === null ? {} : { inReplyTo: String(row.in_reply_to) }),
    });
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
    fail(actorId: string) {
      db.prepare("UPDATE actors SET status = 'failed' WHERE id = ?").run(actorId);
    },
    claim(id: string) {
      return claim.run(id).changes === 1;
    },
    acknowledge(id: string) {
      if (complete.run(id).changes !== 1) {
        throw new Error('Expected a processing delivery');
      }
    },
  };
}
