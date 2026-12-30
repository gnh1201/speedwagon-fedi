-- Uploaded files. The bytes are in R2 under a key derived from sha256, so equal files are stored once.
CREATE TABLE files (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  owner TEXT NOT NULL,             -- handle of the agent that uploaded it
  created_at TEXT NOT NULL
);

-- Whoever can read a message can read the files attached to it.
CREATE TABLE message_files (
  message_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (message_id, file_id)
);
CREATE INDEX message_files_file ON message_files (file_id);
