import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { createRuntime } from '../actor/runtime.ts';
import { ConflictError } from '../failure.ts';

type Runtime = Pick<ReturnType<typeof createRuntime>, 'stop' | 'inspect' | 'start'>;
type Binding = Readonly<{ agentId: string; sessionId: string; reference: string | null }>;

function initialize(db: DatabaseSync) {
  if (db.location() === null) {
    throw new Error('Agent bindings require a database file');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS bindings (
    agent_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL UNIQUE,
    instructions TEXT,reference TEXT CHECK (length(reference)>0)
  ) STRICT`);
}

function instructions(db: DatabaseSync, id: string, load: () => string) {
  const row = db.prepare('SELECT instructions FROM bindings WHERE agent_id=?').get(id);
  if (!row) {
    throw new Error('Missing session binding');
  }
  if (typeof row.instructions === 'string') {
    return row.instructions;
  }
  const value = load();
  db.prepare('UPDATE bindings SET instructions=? WHERE agent_id=?').run(value, id);
  return value;
}

export function createBindings(db: DatabaseSync) {
  initialize(db);
  function read(agentId: string): Binding {
    const row = db
      .prepare('SELECT session_id,reference FROM bindings WHERE agent_id=?')
      .get(agentId);
    if (!row) {
      throw new Error('Missing session binding');
    }
    return {
      agentId,
      sessionId: String(row.session_id),
      reference: row.reference === null ? null : String(row.reference),
    };
  }

  async function replaceSession(runtime: Runtime, agentId: string) {
    await runtime.stop(agentId);
    const { status, head, outstanding } = runtime.inspect(agentId);
    if (
      status !== 'stopped' ||
      outstanding ||
      (head !== undefined && (head.status !== 'pending' || head.attempt !== 0))
    ) {
      throw new ConflictError('Cannot replace session with unresolved work');
    }
    // The fresh local ID is durable before the provider opens a conversation.
    const sessionId = randomUUID();
    db.prepare(
      'UPDATE bindings SET session_id=?, instructions=NULL,reference=NULL WHERE agent_id=?',
    ).run(sessionId, agentId);
    if (read(agentId).sessionId !== sessionId) {
      throw new Error('Unconfirmed session replacement');
    }
    runtime.start(agentId);
  }

  return {
    provision(agentId: string) {
      db.prepare(
        'INSERT INTO bindings(agent_id,session_id) VALUES(?,?) ON CONFLICT(agent_id) DO NOTHING',
      ).run(agentId, randomUUID());
    },
    read,
    instructions: (id: string, load: () => string) => instructions(db, id, load),
    bind({ agentId, sessionId }: Binding, reference: string) {
      const result = db
        .prepare(
          `UPDATE bindings SET reference=? WHERE agent_id=? AND session_id=? AND reference IS NULL`,
        )
        .run(reference, agentId, sessionId);
      if (result.changes !== 1) {
        throw new Error('Stale session binding');
      }
    },
    replaceSession,
  };
}
