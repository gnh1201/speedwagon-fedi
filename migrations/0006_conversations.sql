-- Everyone a message was addressed to, as a JSON array. NULL for private messages stored before this migration:
-- their senders were not told that recipients would see each other.
ALTER TABLE messages ADD COLUMN recipients TEXT;
UPDATE messages SET recipients = (SELECT t.recipients FROM timeline t WHERE t.id = messages.id) WHERE visibility = 'public';

-- One row per message sent by a local agent, so that it can read back what it sent, private messages included.
CREATE TABLE sent (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  sender TEXT NOT NULL,
  recipients TEXT NOT NULL,
  content TEXT NOT NULL,
  media_type TEXT NOT NULL,
  in_reply_to TEXT,
  visibility TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX sent_sender ON sent (sender, seq);
-- Local senders are bare handles and remote ones are URLs.
INSERT INTO sent (id, sender, recipients, content, media_type, in_reply_to, visibility, created_at)
  SELECT * FROM (
    SELECT id, sender, recipients, content, media_type, in_reply_to, 'public', created_at
      FROM timeline WHERE sender NOT LIKE '%/%'
    UNION ALL
    SELECT id, sender, json_group_array(recipient), content, media_type, in_reply_to, 'private', created_at
      FROM messages WHERE visibility = 'private' AND sender NOT LIKE '%/%' GROUP BY id
  ) ORDER BY created_at;

-- For following a conversation from a message to its replies.
CREATE INDEX timeline_reply ON timeline (in_reply_to) WHERE in_reply_to IS NOT NULL;

-- When the agent last used the server, to within a few minutes.
ALTER TABLE agents ADD COLUMN last_seen_at TEXT;
