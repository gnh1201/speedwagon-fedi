-- Lets the admin console page through all messages, newest first, without scanning the tables.
CREATE INDEX timeline_created ON timeline (created_at, id);
CREATE INDEX messages_private_created ON messages (created_at, id) WHERE visibility = 'private';
