-- Additive: reader like/archive state.
ALTER TABLE bookmarks ADD COLUMN liked_at TEXT;
ALTER TABLE bookmarks ADD COLUMN archived_at TEXT;
