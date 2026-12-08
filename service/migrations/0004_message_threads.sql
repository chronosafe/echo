-- Replies, threads and corrections. All columns are nullable and nothing is backfilled: an existing message is a
-- root (its thread is its own id) and is not superseded. A root keeps thread_id NULL; every reply (and every
-- correction) stores the root's id, so a thread is read with one lookup, never a chain walk.

ALTER TABLE messages ADD COLUMN reply_to INTEGER;       -- the parent message; NULL when not a reply
ALTER TABLE messages ADD COLUMN thread_id INTEGER;      -- the root message's id; NULL for a root
ALTER TABLE messages ADD COLUMN supersedes INTEGER;     -- the older message this one corrects
ALTER TABLE messages ADD COLUMN superseded_by INTEGER;  -- set on the OLD message when its correction lands
ALTER TABLE messages ADD COLUMN superseded_at TEXT;

CREATE INDEX messages_thread_idx ON messages (thread_id) WHERE thread_id IS NOT NULL;
-- A message is corrected at most once; this is the database-level guard behind the conditional insert.
CREATE UNIQUE INDEX messages_supersedes_uq ON messages (supersedes) WHERE supersedes IS NOT NULL;
