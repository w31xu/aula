export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS last_commit (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    token TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS actors (
    id TEXT PRIMARY KEY,
    behavior_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'enabled' CHECK (status IN ('enabled', 'stopped', 'failed'))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    receiver_id TEXT NOT NULL REFERENCES actors(id),
    sender_id TEXT REFERENCES actors(id),
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    causation_id TEXT REFERENCES messages(id),
    in_reply_to TEXT
  ) STRICT;

  CREATE TABLE IF NOT EXISTS deliveries (
    message_id TEXT PRIMARY KEY REFERENCES messages(id),
    actor_id TEXT NOT NULL REFERENCES actors(id),
    sequence INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'processing', 'prepared', 'completed', 'discarded')),
    attempt INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0,
    prepared_output TEXT,
    rejection_reason TEXT,
    reply TEXT,
    UNIQUE (actor_id, sequence)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS mailbox ON deliveries (actor_id, sequence)
    WHERE status NOT IN ('completed', 'discarded');

  CREATE TABLE IF NOT EXISTS operations (
    identity TEXT PRIMARY KEY,
    arguments TEXT NOT NULL,
    result TEXT NOT NULL
  ) STRICT;
`;
