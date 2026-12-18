import { DatabaseSync } from 'node:sqlite';
import { SCHEMA } from './schema.ts';

export function openDatabase(path: string) {
  const db = new DatabaseSync(path);
  try {
    if (db.location() === null) {
      throw new Error('Actor storage requires a database file');
    }
    // Retaining a shared lock during acquisition can block both competing openers.
    db.exec('BEGIN EXCLUSIVE');
    db.exec('PRAGMA locking_mode = EXCLUSIVE');
    db.exec(SCHEMA);
    db.exec('COMMIT');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transact<T>(db: DatabaseSync, write: () => T): T {
  db.exec('BEGIN');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK');
    }
    throw error;
  }
}
