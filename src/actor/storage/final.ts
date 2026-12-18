import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { transact } from './database.ts';
import { type Envelope, enqueue, recordOperation, refusal } from './messages.ts';

type Prepared = Envelope & { id: string };

function prepare(db: DatabaseSync, input: string, envelope: Envelope) {
  const output: Prepared = { ...envelope, id: randomUUID() };
  const result = db
    .prepare(`
    UPDATE deliveries SET status = 'prepared', prepared_output = ?, revision = revision + 1
    WHERE message_id = ? AND status = 'processing'
  `)
    .run(JSON.stringify(output), input);
  if (result.changes !== 1) {
    throw new Error('Expected a processing delivery');
  }
}

function apply(db: DatabaseSync, input: string, capacity: number) {
  return transact(db, () => {
    const source = db
      .prepare(`
      SELECT actor_id, prepared_output FROM deliveries
      WHERE message_id = ? AND status = 'prepared' AND rejection_reason IS NULL
    `)
      .get(input);
    if (!source) {
      throw new Error('Expected a prepared delivery');
    }
    const output = JSON.parse(String(source.prepared_output)) as Prepared;
    const { receiver, content, inReplyTo, id } = output;
    const sender = String(source.actor_id);
    // A self-send replaces the input in the same commit.
    const reason = refusal(db, receiver, capacity + Number(sender === receiver));
    if (reason) {
      db.prepare(`
        UPDATE deliveries SET rejection_reason = ?, revision = revision + 1 WHERE message_id = ?
      `).run(reason, input);
      return;
    }
    const receipt = enqueue(db, output, id, { id: input, sender });
    recordOperation(
      db,
      JSON.stringify(['final', input]),
      JSON.stringify([receiver, content, inReplyTo]),
      receipt,
    );
    db.prepare(`
      UPDATE deliveries SET status = 'completed', revision = revision + 1 WHERE message_id = ?
    `).run(input);
    return receiver;
  });
}

export function createFinalDelivery(db: DatabaseSync, capacity: number) {
  // Reconcile before collecting ready actors. A recorded refusal needs an explicit decision.
  const pending = db
    .prepare(`
    SELECT message_id FROM deliveries WHERE status = 'prepared' AND rejection_reason IS NULL
  `)
    .all();
  for (const row of pending) {
    apply(db, String(row.message_id), capacity);
  }

  return (input: string, output: Envelope) => {
    prepare(db, input, output);
    return apply(db, input, capacity);
  };
}
