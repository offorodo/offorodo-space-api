# Data model

The first migration establishes the metadata model. File bytes are intentionally stored outside D1.

## Ownership boundaries

- `users`: account identity and status.
- `sessions`: hashed session-token lookup; never store raw bearer tokens.
- `vaults`: user-owned note collections.
- `files`: file/folder tree and current opaque storage pointer.
- `file_versions`: immutable version history and opaque storage pointers.
- `bookmarks`: user-owned saved links.
- `jobs`: import/export/backup/reindex state and resumable checkpoints.
- `audit_events`: security and data-change audit trail.

## Required query rule

Every query that reads or mutates a user-owned resource must include the authenticated `user_id` ownership boundary. For nested resources, verify ownership through the parent vault or resource in the same query/transaction. Never trust a user ID supplied in a request body.

## Storage abstraction

The database stores `storage_provider` and `storage_ref` values, not file bytes. The provider adapter will be implemented separately and must support upload, download/stream, delete, and integrity verification. Telegram is a planned provider, not yet implemented.

## Migration policy

Migrations are append-only. Do not edit a migration after it has been applied to any database; add a new numbered migration instead.
