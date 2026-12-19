import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'vitest';
import { createRecovery } from '../../src/actor/storage/recovery.ts';
import { SCHEMA } from '../../src/actor/storage/schema.ts';

test('complete keeps the instance while retry and discard invalidate it even on rollback', (t) => {
  const db = new DatabaseSync(':memory:');
  t.onTestFinished(() => db.close());
  db.exec(SCHEMA);
  db.exec(`
    INSERT INTO actors(id,behavior_key) VALUES('a','work');
    INSERT INTO messages(id,receiver_id,content,created_at) VALUES('m','a','test',0);
    INSERT INTO deliveries(message_id,actor_id,sequence,status,revision)
      VALUES('m','a',1,'processing',1);
    CREATE TRIGGER reject_change BEFORE UPDATE ON deliveries
      BEGIN SELECT RAISE(ABORT,'rollback'); END;
  `);
  const events: string[] = [];
  const recovery = createRecovery(db, 1, {
    isRunning: () => false,
    discard: (id) => {
      events.push(`discard ${id}`);
    },
    wake: (id) => {
      events.push(`wake ${id}`);
    },
  });
  for (const decision of ['retry', 'discard'] as const) {
    assert.throws(() => recovery.resolve({ id: 'm', revision: 1, decision }), /rollback/);
    assert.deepEqual(events.splice(0), ['discard a']);
  }
  db.exec('DROP TRIGGER reject_change');
  recovery.resolve({ id: 'm', revision: 1, decision: 'complete' });
  assert.deepEqual(events, ['wake a']);
});
