-- Calendar tags and archive. Additive: existing events keep working (no tags, not archived).
-- Every *_at column is TEXT holding a UTC ISO-8601 time set by the Worker (as in 0001).

-- Set by the owner's "clear past events"; NULL = visible. Archive hides, it never deletes.
ALTER TABLE events ADD COLUMN archived_at TEXT;

-- A tag is a short lowercase label on an event; the colour is derived from the name, never stored.
CREATE TABLE event_tags (
  event_id INTEGER NOT NULL,
  tag      TEXT NOT NULL,
  PRIMARY KEY (event_id, tag)
);

CREATE INDEX idx_event_tags_tag ON event_tags(tag, event_id);
CREATE INDEX idx_events_archived ON events(project_id, archived_at);
