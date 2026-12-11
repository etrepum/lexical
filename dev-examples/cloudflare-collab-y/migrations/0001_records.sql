-- The index of records that the list page reads. Each record's Durable
-- Object writes its row (see RecordRoom.writeIndex).
CREATE TABLE records (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  -- Name and summary lowercased by the record's Durable Object
  -- (RecordRoom.writeIndex; SQLite's LIKE folds only ASCII letters), for
  -- search.
  search TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE INDEX records_updated_at ON records (updated_at DESC);
