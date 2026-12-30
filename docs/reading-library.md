# Reading library storage

D1 is the source of truth. Article bodies are private Vercel Blob objects
(`articles/<bookmark>/<uuid>.txt`) that only this Worker reads, writes and deletes.
Neither the token nor a Blob path is ever returned to a client.

## Configuration

| Name | Kind | Required | Meaning |
| --- | --- | --- | --- |
| `BLOB_READ_WRITE_TOKEN` | Worker secret | yes, for article content | Token of the existing **private** Blob store |
| `ARTICLE_STORAGE_LIMIT_BYTES` | Worker var | no | Cap on article bytes (default 500000000). One article is capped at 2 MB |

Without the token, content routes answer `503 storage_not_configured`; everything else works.
No frontend variables change. Vercel's OIDC sign-in does not work from a Cloudflare Worker.

## Deploy

1. Vercel: open the private Blob store, Projects tab, Update Project Connection, and
   select "Add a read-write token env var". Copy `BLOB_READ_WRITE_TOKEN`.
2. Back up D1: `npx wrangler d1 export offorodo-space-db --remote --output backup.sql`
   (keep the file out of Git).
3. `npx wrangler d1 migrations list offorodo-space-db --remote` (expect only 0017 pending).
4. `npx wrangler d1 migrations apply offorodo-space-db --remote`
5. `npx wrangler secret put BLOB_READ_WRITE_TOKEN`
6. `npx wrangler deploy`
7. Signed in, `GET /api/v1/reading/usage` should show `"configured": true`. Quick-save a page
   with the extension and confirm it appears in Bookmarks.

Rollback: redeploy the previous Worker. The migration is additive and can stay.

## API

All routes are under `/api/v1/reading`, owner session only. Writes need `Origin` and `X-CSRF-Token`.
Replies are `{ "data": ... }` or `{ "error": { "code", "message" } }`.

| Route | Methods | Body |
| --- | --- | --- |
| `bookmarks/:id` | GET, PATCH | `folder_id` (or null) |
| `bookmarks/:id/content` | GET, POST, DELETE | `content`, `format` (html, text, markdown), optional `title`, `author`, `site_name`, `excerpt`, `language`, `word_count` |
| `bookmarks/:id/extraction` | PATCH | `status` (pending, extracting, failed), `error_code`, `error_message` |
| `bookmarks/:id/progress` | PATCH | `progress` (0 to 1), `position` |
| `bookmarks/:id/sessions` | GET, POST | |
| `sessions/:id` | PATCH | `active_seconds`, `ended` |
| `bookmarks/:id/highlights` | GET, POST | `quote`, `start_offset`, `end_offset`, `color` |
| `highlights/:id` | PATCH, DELETE | `color` |
| `bookmarks/:id/annotations` | GET, POST | `body`, `highlight_id` |
| `annotations/:id` | PATCH, DELETE | `body` |
| `folders`, `folders/:id` | GET, POST / PATCH, DELETE | `name`, `sort_order` |
| `tags` | GET | |
| `usage` | GET | |

## Behaviour to rely on

- Stored HTML is **untrusted**. Sanitize it before rendering.
- `ready` is set only by storing content. A failed refresh keeps the older copy readable.
- Moving a bookmark to Trash keeps its reading data. Emptying Trash removes it, and triggers
  queue the Blob files in `blob_deletions`; the cron deletes them and retries failures.
- Tags: `bookmarks.tags_json` is authoritative; `tags` and `bookmark_tags` are trigger-maintained.
- A highlight keeps the `content_sha256` it was made on, so moved offsets can be detected.
