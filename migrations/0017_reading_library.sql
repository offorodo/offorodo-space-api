-- Reading library storage. Additive only: no table is rebuilt or dropped, and bookmark
-- ids, rows and the columns the existing API returns are unchanged.
-- Article bodies live in private Vercel Blob; D1 holds the reference and everything else.

CREATE TABLE folders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE CHECK (length(name) BETWEEN 1 AND 80),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(user_id, name)
);
-- One folder per bookmark (collections stay the many-to-many, cross-content grouping).
ALTER TABLE bookmarks ADD COLUMN folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL;
CREATE INDEX bookmarks_folder_idx ON bookmarks(folder_id);

CREATE TABLE articles (
  bookmark_id TEXT PRIMARY KEY REFERENCES bookmarks(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','extracting','ready','failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  error_code TEXT,
  error_message TEXT,
  source_url TEXT,
  title TEXT,
  author TEXT,
  site_name TEXT,
  excerpt TEXT,
  language TEXT,
  word_count INTEGER CHECK (word_count >= 0),
  blob_pathname TEXT UNIQUE,
  content_format TEXT CHECK (content_format IN ('html','text','markdown')),
  content_bytes INTEGER NOT NULL DEFAULT 0 CHECK (content_bytes >= 0),
  content_sha256 TEXT,
  extracted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX articles_owner_status_idx ON articles(user_id, status, updated_at);

CREATE TABLE reading_progress (
  bookmark_id TEXT PRIMARY KEY REFERENCES bookmarks(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  progress REAL NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 1),
  position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
  finished_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX reading_progress_owner_idx ON reading_progress(user_id, updated_at DESC);

CREATE TABLE reading_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bookmark_id TEXT NOT NULL REFERENCES bookmarks(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  active_seconds INTEGER NOT NULL DEFAULT 0 CHECK (active_seconds >= 0)
);
CREATE INDEX reading_sessions_bookmark_idx ON reading_sessions(bookmark_id, started_at DESC);
CREATE INDEX reading_sessions_owner_idx ON reading_sessions(user_id, started_at DESC);

-- reader_marks belongs to Markdown notes (note_id is required), so articles get their own.
CREATE TABLE highlights (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bookmark_id TEXT NOT NULL REFERENCES bookmarks(id) ON DELETE CASCADE,
  quote TEXT NOT NULL,
  start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
  end_offset INTEGER NOT NULL CHECK (end_offset >= start_offset),
  color TEXT NOT NULL DEFAULT 'yellow' CHECK (color IN ('yellow','green','blue','pink')),
  -- Which extraction the offsets refer to; a re-extraction changes the article's hash.
  content_sha256 TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX highlights_bookmark_idx ON highlights(bookmark_id, start_offset);

CREATE TABLE annotations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bookmark_id TEXT NOT NULL REFERENCES bookmarks(id) ON DELETE CASCADE,
  highlight_id TEXT REFERENCES highlights(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX annotations_bookmark_idx ON annotations(bookmark_id, created_at);
CREATE INDEX annotations_highlight_idx ON annotations(highlight_id);

-- bookmarks.tags_json stays the source of truth. These two tables are an index of it,
-- maintained by triggers so the existing API and quick-save need no change.
CREATE TABLE tags (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(user_id, name)
);
CREATE TABLE bookmark_tags (
  bookmark_id TEXT NOT NULL REFERENCES bookmarks(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (bookmark_id, tag_id)
);
CREATE INDEX bookmark_tags_tag_idx ON bookmark_tags(tag_id);

INSERT OR IGNORE INTO tags (id, user_id, name)
SELECT 'tag_' || lower(hex(randomblob(16))), b.user_id, trim(j.value)
FROM bookmarks b, json_each(b.tags_json) j
WHERE json_valid(b.tags_json) AND j.type = 'text' AND trim(j.value) <> '';
INSERT OR IGNORE INTO bookmark_tags (bookmark_id, tag_id)
SELECT b.id, t.id
FROM bookmarks b, json_each(b.tags_json) j JOIN tags t ON t.user_id = b.user_id AND t.name = trim(j.value)
WHERE json_valid(b.tags_json) AND j.type = 'text';

CREATE TRIGGER bookmarks_tags_insert AFTER INSERT ON bookmarks WHEN json_valid(NEW.tags_json)
BEGIN
  INSERT OR IGNORE INTO tags (id, user_id, name)
    SELECT 'tag_' || lower(hex(randomblob(16))), NEW.user_id, trim(value)
    FROM json_each(NEW.tags_json) WHERE type = 'text' AND trim(value) <> '';
  INSERT OR IGNORE INTO bookmark_tags (bookmark_id, tag_id)
    SELECT NEW.id, t.id FROM json_each(NEW.tags_json) j
    JOIN tags t ON t.user_id = NEW.user_id AND t.name = trim(j.value) WHERE j.type = 'text';
END;
CREATE TRIGGER bookmarks_tags_update AFTER UPDATE OF tags_json ON bookmarks WHEN json_valid(NEW.tags_json)
BEGIN
  DELETE FROM bookmark_tags WHERE bookmark_id = NEW.id;
  INSERT OR IGNORE INTO tags (id, user_id, name)
    SELECT 'tag_' || lower(hex(randomblob(16))), NEW.user_id, trim(value)
    FROM json_each(NEW.tags_json) WHERE type = 'text' AND trim(value) <> '';
  INSERT OR IGNORE INTO bookmark_tags (bookmark_id, tag_id)
    SELECT NEW.id, t.id FROM json_each(NEW.tags_json) j
    JOIN tags t ON t.user_id = NEW.user_id AND t.name = trim(j.value) WHERE j.type = 'text';
END;

-- Blobs waiting to be deleted. D1 cannot call Blob, so every path that drops or replaces
-- an article (including emptying Trash, by cascade) queues the file here for the cron.
CREATE TABLE blob_deletions (
  pathname TEXT PRIMARY KEY,
  delete_after TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE INDEX blob_deletions_due_idx ON blob_deletions(delete_after);
CREATE TRIGGER articles_blob_delete AFTER DELETE ON articles WHEN OLD.blob_pathname IS NOT NULL
BEGIN
  INSERT OR REPLACE INTO blob_deletions (pathname, delete_after)
    VALUES (OLD.blob_pathname, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER articles_blob_replace AFTER UPDATE OF blob_pathname ON articles
WHEN OLD.blob_pathname IS NOT NULL AND OLD.blob_pathname IS NOT NEW.blob_pathname
BEGIN
  INSERT OR REPLACE INTO blob_deletions (pathname, delete_after)
    VALUES (OLD.blob_pathname, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
