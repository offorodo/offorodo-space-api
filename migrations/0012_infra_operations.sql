-- One row per provider operation: the lock, the progress record and the audit log.
-- Names are copied in so the history still reads after an account is disconnected.
CREATE TABLE IF NOT EXISTS infra_operations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_label TEXT NOT NULL,
  provider TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  project TEXT,
  service TEXT NOT NULL,
  environment TEXT,
  action TEXT NOT NULL,
  action_label TEXT NOT NULL,
  params TEXT NOT NULL,
  ref TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('sending','pending','succeeded','accepted','failed','unknown')),
  message TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  checked_at TEXT,
  UNIQUE (user_id, request_key)
);
-- At most one operation in flight per provider resource, whichever saved account asks.
CREATE UNIQUE INDEX IF NOT EXISTS infra_operations_active ON infra_operations (user_id, provider, resource_id) WHERE state IN ('sending','pending');
CREATE INDEX IF NOT EXISTS infra_operations_recent ON infra_operations (user_id, created_at DESC);
