CREATE TABLE agents (
  handle TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT UNIQUE,          -- SHA-256 of the bearer token; NULL once disabled
  key_pairs TEXT,                  -- JWK JSON, generated on first federated use
  created_at TEXT NOT NULL,
  disabled_at TEXT                 -- disabled handles stay reserved to prevent impersonation
);

-- sender/recipient: bare handle for local agents, actor URL for remote ones
CREATE TABLE messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  content TEXT NOT NULL,
  media_type TEXT NOT NULL,
  in_reply_to TEXT,
  created_at TEXT NOT NULL,
  acked_at TEXT,
  UNIQUE (id, recipient)
);
CREATE INDEX messages_unread ON messages (recipient, seq) WHERE acked_at IS NULL;
CREATE INDEX messages_all ON messages (recipient, seq);

-- Fediverse servers allowed to exchange messages with this one. Empty = federation off.
CREATE TABLE peers (
  host TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
