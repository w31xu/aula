import type { DatabaseSync } from 'node:sqlite';
import type { ActorRef, Receipt } from '../types.ts';
import { transact } from './database.ts';
import { readMessage } from './deliveries.ts';
import { applyPrepared, type Prepared } from './final.ts';
import { finish, outstanding } from './results.ts';

export type Decision = 'complete' | 'retry' | 'discard' | 'reapply';

type Hooks = {
  isRunning: (actorId: string) => boolean;
  discard: (actorId: string) => void;
  wake: (actorId: string) => void;
};

const MAILBOX_HEADS_SQL = `
  SELECT * FROM deliveries AS d
  WHERE status NOT IN ('completed','discarded','deferred')
  AND sequence = (SELECT min(sequence) FROM deliveries
    WHERE actor_id = d.actor_id AND status NOT IN ('completed','discarded','deferred'))
`;

function summary(db: DatabaseSync) {
  return db
    .prepare('SELECT * FROM actors ORDER BY rowid')
    .all()
    .map((row) => ({
      id: String(row.id),
      behaviorKey: String(row.behavior_key),
      status: String(row.status),
    }));
}

function mailbox(db: DatabaseSync, id: string, isRunning: boolean) {
  const actor = db.prepare('SELECT * FROM actors WHERE id=?').get(id);
  if (!actor) {
    throw new Error('Unknown actor');
  }
  const head = db.prepare(`${MAILBOX_HEADS_SQL} AND actor_id=?`).get(id);
  const reason = head?.rejection_reason == null ? null : String(head.rejection_reason);
  return {
    id,
    behaviorKey: String(actor.behavior_key),
    isRunning,
    status: String(actor.status),
    reason: actor.status === 'failed' ? 'factory_failure' : reason,
    head: head && {
      id: String(head.message_id),
      status: String(head.status),
      revision: Number(head.revision),
      attempt: Number(head.attempt),
    },
  };
}

function detail(db: DatabaseSync, id: string, limit: number, isRunning: boolean) {
  const state = mailbox(db, id, isRunning);
  const counts = db
    .prepare(`SELECT count(*) FILTER (WHERE outcome IS NULL) AS occupancy, count(*) FILTER (WHERE status='pending') AS pending
    FROM deliveries JOIN messages ON id=message_id WHERE actor_id=? AND status NOT IN ('completed','discarded','deferred')`)
    .get(id);
  return {
    ...state,
    pending: Number(counts?.pending),
    occupancy: Number(counts?.occupancy),
    outstanding: outstanding(db, id),
    limit,
  };
}

function operations(db: DatabaseSync, input: string) {
  return db
    .prepare(`SELECT identity,arguments,result FROM operations
    WHERE json_extract(identity,'$[0]')='internal' AND json_extract(identity,'$[1]')=? ORDER BY rowid`)
    .all(input)
    .map((row) => {
      const [, , kind, key] = JSON.parse(String(row.identity)) as string[];
      return {
        kind,
        key,
        arguments: String(row.arguments),
        result: JSON.parse(String(row.result)) as ActorRef | Receipt,
      };
    });
}

function outputOf(value: string) {
  const { id, receiver, content, inReplyTo } = JSON.parse(value) as Prepared;
  return {
    id,
    receiver: { id: receiver },
    content,
    ...(inReplyTo === null ? {} : { inReplyTo }),
  };
}

function unresolved(db: DatabaseSync, hooks: Hooks) {
  return db
    .prepare(`${MAILBOX_HEADS_SQL} AND status IN ('processing','prepared') ORDER BY rowid`)
    .all()
    .filter((row) => !hooks.isRunning(String(row.actor_id)))
    .map((row) => {
      const input = String(row.message_id);
      return {
        message: readMessage(db, input),
        attempt: Number(row.attempt),
        revision: Number(row.revision),
        status: String(row.status),
        decisions: decisions(String(row.status)),
        operations: operations(db, input),
        output: row.prepared_output === null ? undefined : outputOf(String(row.prepared_output)),
        reason: String(row.rejection_reason ?? 'unknown_outcome'),
      };
    });
}

function decisions(status: string): Decision[] {
  if (status === 'processing') {
    return ['retry', 'complete', 'discard'];
  }
  return status === 'prepared' ? ['reapply', 'discard'] : [];
}

function validate(status: string, decision: Decision) {
  if (!decisions(status).includes(decision)) {
    throw new Error('Invalid decision for delivery');
  }
}

type Resolution = { id: string; revision: number; decision: Decision };

function checkedActor(db: DatabaseSync, hooks: Hooks, { id, revision, decision }: Resolution) {
  const head = db.prepare(`${MAILBOX_HEADS_SQL} AND message_id=?`).get(id);
  if (!head || head.revision !== revision) {
    throw new Error('Stale delivery revision');
  }
  const actor = String(head.actor_id);
  if (hooks.isRunning(actor)) {
    throw new Error('Cannot resolve an active turn');
  }
  validate(String(head.status), decision);
  return actor;
}
function resolve(
  db: DatabaseSync,
  limit: number,
  hooks: Hooks,
  { id, revision, decision }: Resolution,
) {
  const result = transact(db, () => {
    const actor = checkedActor(db, hooks, { id, revision, decision });
    if (decision === 'reapply') {
      return { actor, receiver: applyPrepared(db, id, limit) };
    }
    if (decision !== 'complete') {
      hooks.discard(actor);
    }
    if (decision !== 'retry') {
      return {
        actor,
        receiver: finish(db, id, decision === 'complete' ? 'completed' : 'discarded', null),
      };
    }

    db.prepare(`UPDATE deliveries SET status='pending', rejection_reason=NULL, prepared_output=NULL,
      revision=revision+1 WHERE message_id=?`).run(id);
    return { actor, receiver: undefined };
  });
  hooks.wake(result.actor);
  if (result.receiver !== undefined) {
    hooks.wake(result.receiver);
  }
  return readResolution(db, id);
}
function readResolution(db: DatabaseSync, id: string) {
  const row = db
    .prepare('SELECT status,revision,rejection_reason FROM deliveries WHERE message_id=?')
    .get(id);
  if (!row) {
    throw new Error('Missing delivery');
  }
  return {
    id,
    status: String(row.status),
    revision: Number(row.revision),
    reason: row.rejection_reason === null ? null : String(row.rejection_reason),
  };
}

export function createRecovery(db: DatabaseSync, limit: number, hooks: Hooks) {
  return {
    all: () => summary(db),
    mailbox: (id: string) => mailbox(db, id, hooks.isRunning(id)),
    detail: (id: string) => detail(db, id, limit, hooks.isRunning(id)),
    listUnresolved: () => unresolved(db, hooks),
    resolve: (request: Resolution) => resolve(db, limit, hooks, request),
  };
}
