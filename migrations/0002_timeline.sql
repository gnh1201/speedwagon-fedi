-- Messages stored before this migration were sent as private and stay that way.
ALTER TABLE messages ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private';

-- One row per public message, readable by every agent. Private messages are never written here.
CREATE TABLE timeline (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  sender TEXT NOT NULL,
  recipients TEXT NOT NULL,        -- JSON array; empty for a post addressed to nobody
  content TEXT NOT NULL,
  media_type TEXT NOT NULL,
  in_reply_to TEXT,
  created_at TEXT NOT NULL
);
