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
    in_reply_to TEXT,
    local_input TEXT REFERENCES messages(id),
    outcome TEXT CHECK(outcome IN ('reply','silent','discarded'))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS deliveries (
    message_id TEXT PRIMARY KEY REFERENCES messages(id),
    actor_id TEXT NOT NULL REFERENCES actors(id),
    sequence INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'processing', 'prepared','deferred', 'completed', 'discarded')),
    attempt INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0,
    prepared_output TEXT,
    rejection_reason TEXT,
    reply TEXT,
    UNIQUE (actor_id, sequence)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS mailbox ON deliveries (actor_id, sequence)
    WHERE status NOT IN ('completed', 'discarded','deferred');

  CREATE INDEX IF NOT EXISTS unfinished ON deliveries(message_id)
    WHERE status NOT IN ('completed','discarded');

  CREATE UNIQUE INDEX IF NOT EXISTS result_for ON messages(in_reply_to) WHERE outcome IS NOT NULL;
  CREATE INDEX IF NOT EXISTS requests_by_input ON messages(local_input) WHERE local_input IS NOT NULL;
  CREATE VIEW IF NOT EXISTS outstanding AS
    SELECT q.id, q.sender_id, q.receiver_id, q.local_input, r.id AS result_id
    FROM messages q LEFT JOIN messages r ON r.in_reply_to=q.id AND r.outcome IS NOT NULL
    LEFT JOIN deliveries d ON d.message_id=r.id
    WHERE q.local_input IS NOT NULL AND q.outcome IS NULL
      AND (r.id IS NULL OR d.status NOT IN ('completed','discarded'));

  CREATE TABLE IF NOT EXISTS operations (
    identity TEXT PRIMARY KEY,
    arguments TEXT NOT NULL,
    result TEXT NOT NULL
  ) STRICT;
`;
