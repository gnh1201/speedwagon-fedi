-- OAuth for MCP clients that cannot send a fixed token, such as Gemini. They register themselves (RFC 7591).
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  secret_hash TEXT,                -- NULL for public clients, which rely on PKCE alone
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,     -- JSON array
  created_at TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0 -- registrations that no agent has ever approved are deleted after a day
);

-- One approval by an agent. It starts with a code, which is exchanged once for a refresh token.
CREATE TABLE oauth_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  token_hash TEXT NOT NULL,        -- the agent's token it was approved with: replacing the token ends the grant
  redirect_uri TEXT NOT NULL,
  code_hash TEXT UNIQUE,           -- NULL once exchanged
  code_challenge TEXT NOT NULL,
  refresh_hash TEXT UNIQUE,        -- NULL until exchanged
  expires_at TEXT NOT NULL
);
CREATE INDEX oauth_grants_expiry ON oauth_grants (expires_at);

CREATE TABLE oauth_access_tokens (
  hash TEXT PRIMARY KEY,
  grant_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX oauth_access_tokens_grant ON oauth_access_tokens (grant_id);
CREATE INDEX oauth_access_tokens_expiry ON oauth_access_tokens (expires_at);
