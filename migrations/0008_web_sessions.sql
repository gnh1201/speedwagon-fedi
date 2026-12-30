-- Web access now requires logging in with the handle and token. agents.web_code is no longer used.
CREATE TABLE web_sessions (
  id_hash TEXT PRIMARY KEY,        -- SHA-256 of the cookie
  handle TEXT NOT NULL,
  token_hash TEXT NOT NULL,        -- the token it was opened with: replacing the token ends the session
  expires_at TEXT NOT NULL
);
CREATE INDEX web_sessions_expiry ON web_sessions (expires_at);
