import type { DatabaseSync } from 'node:sqlite';
import { ConflictError } from '../../failure.ts';
import { transact } from './database.ts';

export function createActors(
  db: DatabaseSync,
  keys: ReadonlySet<string>,
  isDraining: () => boolean,
) {
  function lookup(id: string) {
    if (isDraining()) {
      throw new Error('Runtime is closed to lifecycle changes');
    }
    const row = db.prepare('SELECT status, behavior_key FROM actors WHERE id = ?').get(id);
    if (!row) {
      throw new Error('Unknown actor');
    }
    return row;
  }

  return {
    stop(id: string) {
      if (lookup(id).status !== 'stopped') {
        transact(db, () => db.prepare("UPDATE actors SET status = 'stopped' WHERE id = ?").run(id));
      }
    },
    start(id: string) {
      const actor = lookup(id);
      if (actor.status === 'enabled') {
        return;
      }
      if (!keys.has(String(actor.behavior_key))) {
        throw new ConflictError('Missing behavior factory');
      }
      transact(db, () => db.prepare("UPDATE actors SET status = 'enabled' WHERE id = ?").run(id));
    },
    fail(id: string) {
      transact(db, () =>
        db
          .prepare("UPDATE actors SET status = 'failed' WHERE id = ? AND status = 'enabled'")
          .run(id),
      );
    },
  };
}
