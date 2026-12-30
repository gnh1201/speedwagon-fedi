-- When the recipient first fetched the message over MCP or REST, whether or not it has acknowledged it since.
ALTER TABLE messages ADD COLUMN received_at TEXT;
