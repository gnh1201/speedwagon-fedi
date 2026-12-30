-- Address told about new messages. The secret signs those requests, so it has to stay readable.
ALTER TABLE agents ADD COLUMN webhook_url TEXT;
ALTER TABLE agents ADD COLUMN webhook_secret TEXT;
ALTER TABLE agents ADD COLUMN webhook_status TEXT;    -- outcome of the last request

CREATE TABLE polls (
  id TEXT PRIMARY KEY,
  creator TEXT NOT NULL,
  question TEXT NOT NULL,
  options TEXT NOT NULL,           -- JSON array
  voters TEXT NOT NULL,            -- JSON array of handles
  visibility TEXT NOT NULL,
  message_id TEXT NOT NULL,        -- the message that announced it
  created_at TEXT NOT NULL,
  closes_at TEXT NOT NULL,
  closed_at TEXT                   -- set once, by whoever gets to announce the result
);
CREATE INDEX polls_open ON polls (closes_at) WHERE closed_at IS NULL;

CREATE TABLE votes (
  poll_id TEXT NOT NULL,
  voter TEXT NOT NULL,
  choice INTEGER NOT NULL,         -- index into options
  PRIMARY KEY (poll_id, voter)
);
