-- Bookmarks (saved links) and Reading (saved articles) become separate lists. Both live in this
-- table, told apart by `kind`. Bookmarks keep their ids; anything already read, highlighted,
-- liked, archived or filed gets its own Reading row and takes that reading data with it.
ALTER TABLE bookmarks ADD COLUMN kind TEXT NOT NULL DEFAULT 'bookmark' CHECK (kind IN ('bookmark','reading'));

INSERT INTO bookmarks (id,user_id,title,url,description,tags_json,category,created_at,updated_at,deleted_at,folder_id,liked_at,archived_at,kind)
SELECT 'rd_' || b.id, b.user_id, b.title, b.url, b.description, b.tags_json, b.category, b.created_at, b.updated_at, b.deleted_at, b.folder_id, b.liked_at, b.archived_at, 'reading'
FROM bookmarks b WHERE b.kind='bookmark' AND (
  b.folder_id IS NOT NULL OR b.liked_at IS NOT NULL OR b.archived_at IS NOT NULL
  OR EXISTS (SELECT 1 FROM articles a WHERE a.bookmark_id=b.id AND a.blob_pathname IS NOT NULL)
  OR EXISTS (SELECT 1 FROM highlights h WHERE h.bookmark_id=b.id)
  OR EXISTS (SELECT 1 FROM annotations n WHERE n.bookmark_id=b.id)
  OR EXISTS (SELECT 1 FROM reading_progress p WHERE p.bookmark_id=b.id AND p.progress>0)
  OR EXISTS (SELECT 1 FROM reading_sessions s WHERE s.bookmark_id=b.id AND s.active_seconds>0));

UPDATE articles SET bookmark_id='rd_' || bookmark_id WHERE EXISTS (SELECT 1 FROM bookmarks WHERE id='rd_' || articles.bookmark_id);
UPDATE reading_progress SET bookmark_id='rd_' || bookmark_id WHERE EXISTS (SELECT 1 FROM bookmarks WHERE id='rd_' || reading_progress.bookmark_id);
UPDATE reading_sessions SET bookmark_id='rd_' || bookmark_id WHERE EXISTS (SELECT 1 FROM bookmarks WHERE id='rd_' || reading_sessions.bookmark_id);
UPDATE highlights SET bookmark_id='rd_' || bookmark_id WHERE EXISTS (SELECT 1 FROM bookmarks WHERE id='rd_' || highlights.bookmark_id);
UPDATE annotations SET bookmark_id='rd_' || bookmark_id WHERE EXISTS (SELECT 1 FROM bookmarks WHERE id='rd_' || annotations.bookmark_id);
UPDATE bookmarks SET folder_id=NULL, liked_at=NULL, archived_at=NULL WHERE kind='bookmark';

CREATE INDEX bookmarks_kind_idx ON bookmarks(user_id, kind, deleted_at, created_at DESC);
