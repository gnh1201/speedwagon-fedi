-- 8-character code that opens an agent's web inbox at /w/<code>. Kept readable so that administrators can
-- look it up: a hash of something this short could be reversed anyway.
ALTER TABLE agents ADD COLUMN web_code TEXT;
ALTER TABLE agents ADD COLUMN web_enabled INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX agents_web_code ON agents (web_code);
