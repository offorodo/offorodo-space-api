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
| `save` | POST | `url`, `title`, `quote`, `prefix`, `suffix` |
| `tags` | GET | |
| `usage` | GET | |

## Behaviour to rely on

- Stored HTML is **untrusted**. Sanitize it before rendering.
- `ready` is set only by storing content. A failed refresh keeps the older copy readable.
- Moving a bookmark to Trash keeps its reading data. Emptying Trash removes it, and triggers
  queue the Blob files in `blob_deletions`; the cron deletes them and retries failures.
- Tags: `bookmarks.tags_json` is authoritative; `tags` and `bookmark_tags` are trigger-maintained.
- A highlight keeps the `content_sha256` it was made on, so moved offsets can be detected.

## Statistics

`GET stats?offset=<minutes east of UTC>` and `GET history?before=<cursor>`. `marks?bookmark=<id>`
narrows highlights to one article. Time is only what sessions recorded; nothing is backfilled.
`usage` also reports `database_used` against the D1 free limit.

## Backup and recovery

A backup holds password hashes, encrypted keys and every article. Keep it private and out of Git.

```bash
export BLOB_READ_WRITE_TOKEN=...   # from Vercel
npm run backup -- create backups/$(date +%F)          # add: --reuse backups/<older> to download less
npm run backup -- verify backups/$(date +%F)
```

Each download counts toward Blob transfer and operation limits.

Recover into a **new, empty** database so the old one stays untouched:

1. `npx wrangler d1 create offorodo-space-db-restore`
2. `npx wrangler d1 execute offorodo-space-db-restore --remote --file backups/<date>/d1.sql`
3. `npm run backup -- restore backups/<date>`
4. Put the new name and `database_id` in `wrangler.jsonc`, then `npx wrangler deploy`.

Encrypted provider keys stay readable only with the same `SECRETS_KEY`; keep it, and
`PASSWORD_PEPPER`, somewhere safe outside the backup. For a recent mistake, D1 Time Travel
(`npx wrangler d1 time-travel restore offorodo-space-db --timestamp=<ISO time>`) is quicker.

## Bookmarks and Reading

Separate lists in one table (`bookmarks.kind`). The `bookmarks/:id` routes above accept Reading entries only.

Edit tags with `PATCH reading/bookmarks/:id` and delete with `DELETE reading/bookmarks/:id`.
`PATCH /api/v1/bookmarks/:id` accepts bookmarks only.

## Instaparser extraction

Set the Worker secret `INSTAPARSER_API_KEY` to enable Instaparser for URL-only Reading saves. The Worker sends the article URL to `POST https://www.instaparser.com/api/1/article` with Markdown output, then stores the returned article in the existing private Blob store. The API key is never sent to the browser. Existing saved HTML and Markdown articles are reused across duplicate Reading links, and the local Readability extractor remains available when the secret is not configured. Instaparser errors are surfaced as normal Reading extraction failures; monthly credit exhaustion and rate limiting do not silently switch to a different parser.

Configure locally in `.dev.vars` or in production with `npx wrangler secret put INSTAPARSER_API_KEY`. The free Instaparser tier currently documents 1,000 Article API credits per month; each successful article extraction uses one credit.
