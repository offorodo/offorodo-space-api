-- Bookmarks get their own vaults, separate from note vaults.
CREATE TABLE bookmark_vaults (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(user_id, name)
);
-- Bookmarks with no vault were shown in the oldest one.
UPDATE bookmarks SET vault_id=(SELECT v.id FROM vaults v WHERE v.user_id=bookmarks.user_id AND v.deleted_at IS NULL ORDER BY v.created_at LIMIT 1)
  WHERE kind='bookmark' AND vault_id IS NULL;
-- Vaults that hold bookmarks are copied with the same id, so nothing moves.
INSERT INTO bookmark_vaults (id,user_id,name,created_at)
  SELECT id,user_id,name,created_at FROM vaults WHERE deleted_at IS NULL
  AND id IN (SELECT vault_id FROM bookmarks WHERE kind='bookmark' AND vault_id IS NOT NULL);
