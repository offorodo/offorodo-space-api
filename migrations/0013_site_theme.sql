-- Public homepage theme: the active choice and the owner's saved themes.
CREATE TABLE site_theme (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  active TEXT NOT NULL,
  themes_json TEXT NOT NULL CHECK (json_valid(themes_json)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
