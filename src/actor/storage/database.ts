import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA } from './schema.ts';

export function openDatabase(path: string) {
  const db = new DatabaseSync(path, { timeout: 250 });
  try {
    if (db.location() === null) {
      throw new Error('Actor storage requires a database file');
    }
    // Retaining a shared lock during acquisition can block both competing openers.
    db.exec('BEGIN EXCLUSIVE');
    db.exec('PRAGMA locking_mode = EXCLUSIVE');
    db.exec(SCHEMA);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('deliveries') WHERE name='reply'").get()) {
      db.exec('ALTER TABLE deliveries ADD COLUMN reply TEXT');
    }
    db.exec('COMMIT');
    db.exec('PRAGMA busy_timeout = 0');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function isTransient(error: unknown) {
  if (!(error instanceof Error) || !('errcode' in error)) {
    return false;
  }
  const primary = Number(error.errcode) & 255;
  return primary === 5 || primary === 6; // SQLITE_BUSY or SQLITE_LOCKED
}

export class UnknownCommitError extends Error {
  override readonly name: string = 'UnknownCommitError';
}

function readToken(db: DatabaseSync) {
  try {
    return db.prepare('SELECT token FROM last_commit').get()?.token;
  } catch (cause) {
    throw new UnknownCommitError('Cannot confirm SQLite commit', { cause });
  }
}

function commit(db: DatabaseSync, token: string) {
  db.prepare('INSERT OR REPLACE INTO last_commit VALUES (1, ?)').run(token);
  try {
    db.exec('COMMIT');
  } catch (error) {
    // Exclusive ownership and synchronous readback prevent another writer replacing the token.
    if (db.isTransaction || readToken(db) !== token) {
      throw error;
    }
  }
}

export function transact<T>(db: DatabaseSync, write: () => T): T {
  const token = randomUUID();
  for (let attempt = 1; ; attempt++) {
    try {
      db.exec('BEGIN');
      const result = write();
      commit(db, token);
      return result;
    } catch (error) {
      if (db.isTransaction) {
        db.exec('ROLLBACK');
      }
      if (attempt >= 3 || !isTransient(error)) {
        throw error;
      }
    }
  }
}
