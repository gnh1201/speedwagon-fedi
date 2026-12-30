-- 1: while the poll is open, only the number of votes is shown, not who has voted.
ALTER TABLE polls ADD COLUMN hide_voters INTEGER NOT NULL DEFAULT 0;
-- When those who had not voted were reminded. Set from the start for polls too short to need it.
ALTER TABLE polls ADD COLUMN reminded_at TEXT;
