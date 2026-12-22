-- Authentication support for the first usable API slice.
-- Append-only: safe to apply after 0001 and 0002.
ALTER TABLE sessions ADD COLUMN csrf_hash TEXT;
ALTER TABLE sessions ADD COLUMN csrf_token TEXT;
