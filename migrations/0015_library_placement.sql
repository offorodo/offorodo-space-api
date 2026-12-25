-- Where a published file shows on the homepage ('auto', 'photos' or 'files') and from when.
ALTER TABLE library_files ADD COLUMN section TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE library_files ADD COLUMN show_from TEXT;
