-- Papyra and TeleFLAC stay in the owner's library but are never public.
-- Existing rows are switched to private; nothing is deleted.
UPDATE projects SET visibility='private', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE lower(title) IN ('papyra','teleflac') OR url LIKE '%papyra-bc48.onrender.com%' OR url LIKE '%teleflac-addon.onrender.com%';

UPDATE bookmarks SET visibility='private', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE url LIKE '%papyra-bc48.onrender.com%' OR url LIKE '%teleflac-addon.onrender.com%';

-- These two were previously hardcoded in the frontend, so add them as private records if missing.
INSERT INTO projects (id,user_id,title,description,url,visibility)
SELECT 'prj_papyra', u.id, 'Papyra', 'A quiet place for notes, journals and ideas, with Git-based backups.', 'https://papyra-bc48.onrender.com/', 'private'
FROM users u WHERE u.role='owner'
  AND NOT EXISTS (SELECT 1 FROM projects WHERE lower(title)='papyra' OR url LIKE '%papyra-bc48.onrender.com%');

INSERT INTO projects (id,user_id,title,description,url,visibility)
SELECT 'prj_teleflac', u.id, 'TeleFLAC', 'A Telegram-powered music library and streaming add-on.', 'https://teleflac-addon.onrender.com/', 'private'
FROM users u WHERE u.role='owner'
  AND NOT EXISTS (SELECT 1 FROM projects WHERE lower(title)='teleflac' OR url LIKE '%teleflac-addon.onrender.com%');
