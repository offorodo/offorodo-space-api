CREATE TABLE files (id TEXT PRIMARY KEY, vault_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, size INTEGER, sha256 TEXT, updated_at TEXT NOT NULL, deleted_at TEXT);
CREATE UNIQUE INDEX idx_files_parent_name ON files(vault_id, parent_id, name);
CREATE INDEX idx_files_updated ON files(vault_id, updated_at);
CREATE TABLE file_versions (id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES files(id), revision INTEGER NOT NULL, size INTEGER, sha256 TEXT, created_at TEXT NOT NULL);
CREATE INDEX idx_versions_file ON file_versions(file_id, revision);
CREATE TABLE file_bodies (file_id TEXT NOT NULL, revision INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (file_id, revision));
CREATE TABLE usage_counters (day TEXT NOT NULL, name TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY(day,name));