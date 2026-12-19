import type { DatabaseSync } from 'node:sqlite';
export function createRegistry(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS agents (
 creation_id TEXT PRIMARY KEY, name TEXT NOT NULL, definition TEXT NOT NULL,
 actor_id TEXT UNIQUE, stage TEXT NOT NULL CHECK(stage IN ('creating','active','removing','retired'))
 ) STRICT;
 CREATE UNIQUE INDEX IF NOT EXISTS current_name ON agents(name) WHERE stage!='retired';`);
  return {
    list: () =>
      db
        .prepare("SELECT name, actor_id AS id FROM agents WHERE stage='active' ORDER BY name")
        .all(),
  };
}
