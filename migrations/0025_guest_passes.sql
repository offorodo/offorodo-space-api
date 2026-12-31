-- Temporary guest passwords. Only a hash of each password is kept.
CREATE TABLE guest_passes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  sections TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX guest_passes_hash_idx ON guest_passes(password_hash);

-- Kept apart from `sessions`, so code that only knows about owner sessions can never accept a guest.
CREATE TABLE guest_sessions (
  id TEXT PRIMARY KEY,
  pass_id TEXT NOT NULL REFERENCES guest_passes(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_hash TEXT NOT NULL,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL
);
