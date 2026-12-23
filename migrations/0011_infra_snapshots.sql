-- Last known inventory per account, so it survives Worker restarts and provider outages.
CREATE TABLE IF NOT EXISTS infra_snapshots (
  user_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  key_version TEXT NOT NULL,
  state TEXT NOT NULL,
  message TEXT,
  fetched_at TEXT,
  attempted_at TEXT NOT NULL,
  resources TEXT NOT NULL,
  warnings TEXT NOT NULL,
  PRIMARY KEY (user_id, account_id)
);
