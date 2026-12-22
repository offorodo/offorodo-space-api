-- Expand the existing bookmarks table into the private-first library.
ALTER TABLE bookmarks ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'
  CHECK (visibility IN ('private', 'unlisted', 'public'));
ALTER TABLE bookmarks ADD COLUMN category TEXT NOT NULL DEFAULT 'General';
ALTER TABLE bookmarks ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bookmarks ADD COLUMN deleted_at TEXT;
CREATE INDEX bookmarks_owner_order_idx ON bookmarks(user_id, deleted_at, sort_order, updated_at DESC);
CREATE INDEX bookmarks_public_idx ON bookmarks(visibility, deleted_at, updated_at DESC);
