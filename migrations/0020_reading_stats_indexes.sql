-- Additive: indexes for statistics, the library list and highlights.
CREATE INDEX reading_progress_finished_idx ON reading_progress(user_id, finished_at) WHERE finished_at IS NOT NULL;
CREATE INDEX bookmarks_owner_saved_idx ON bookmarks(user_id, deleted_at, created_at DESC);
CREATE INDEX highlights_owner_idx ON highlights(user_id, bookmark_id, start_offset);
