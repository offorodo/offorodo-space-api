-- 0021 moved entries that had stored text or reading activity. Entries where fetching was tried
-- and failed are Reading records too: give them their own Reading row so they can be retried.
INSERT INTO bookmarks (id,user_id,title,url,description,tags_json,category,created_at,updated_at,deleted_at,folder_id,liked_at,archived_at,kind)
SELECT 'rd_' || b.id, b.user_id, b.title, b.url, b.description, b.tags_json, b.category, b.created_at, b.updated_at, b.deleted_at, b.folder_id, b.liked_at, b.archived_at, 'reading'
FROM bookmarks b WHERE b.kind='bookmark'
  AND EXISTS (SELECT 1 FROM articles a WHERE a.bookmark_id=b.id)
  AND NOT EXISTS (SELECT 1 FROM bookmarks r WHERE r.id='rd_' || b.id);

UPDATE articles SET bookmark_id='rd_' || bookmark_id
WHERE bookmark_id IN (SELECT id FROM bookmarks WHERE kind='bookmark')
  AND EXISTS (SELECT 1 FROM bookmarks r WHERE r.id='rd_' || articles.bookmark_id)
  AND NOT EXISTS (SELECT 1 FROM articles a WHERE a.bookmark_id='rd_' || articles.bookmark_id);
