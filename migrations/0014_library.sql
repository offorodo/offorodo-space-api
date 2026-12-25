CREATE TABLE library_files (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, pathname TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
  description TEXT NOT NULL DEFAULT '', favorite INTEGER NOT NULL DEFAULT 0,
  published INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, deleted_at TEXT
);
