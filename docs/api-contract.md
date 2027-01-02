# Offorodo Space API — `/api/v1` Contract

| | |
|---|---|
| **Status** | Design reference. Implemented route status is tracked by `x-implemented` in `contract/openapi.json`; this branch implements cookie auth and basic private vault/note operations only. |
| **Authority** | `contract/openapi.json` (1.0.0) overrides this document for every route it lists. |
| **Draft version** | `1.0.0-draft.2` |
| **Date** | 2026-12-21 (draft.2 same day) |
| **Changes in draft.2** | (1) `POST /auth/bootstrap` removed: owner creation is a local script, not an HTTP route. (2) Storage objects gain `replicas` and `durability`; Telegram is a best-effort provider (`architecture-decisions.md`). (3) Backups now include inline note content and versions (draft.1 omitted them: a defect). (4) Password hashing section reflects the Workers PBKDF2 constraint. |
| **Reconciliation** | The runtime uses the actual schema in `migrations/0001_initial.sql` through `0003_session_csrf.sql`. Some design routes remain unimplemented; do not infer availability from this document alone. |
| **Companion docs** | `research-and-platform-limits.md` (limits), `worker-protocol.md` (`/api/v1/worker/*`), `ignis-integration.md` (sync and Ignis sessions) |

Platform limits that shape this contract (details in the research doc): 10 ms CPU per request, 50 subrequests and 50 D1 queries per request, 100 MB request body, 100,000 requests/day, 100,000 D1 rows written/day.

---

## 1. Conventions

### 1.1 Transport and format

- Base path `/api/v1`. HTTPS only. JSON (`application/json; charset=utf-8`) unless a route says binary.
- Timestamps: ISO-8601 UTC with `Z`, millisecond precision, e.g. `2026-12-21T09:30:00.123Z`.
- Sizes in bytes (integers). Checksums: lowercase hex SHA-256 (64 chars).
- Unknown JSON fields in requests are rejected with `validation_failed` (strict mode) so client typos are visible.
- Every response carries `X-Request-Id` (also in error bodies) and `X-API-Version: 1`.

### 1.2 Identifiers

Opaque, prefixed, sortable strings. Clients must not parse them.

| Prefix | Resource | Prefix | Resource |
|---|---|---|---|
| `usr_` | user | `bkm_` | bookmark |
| `ses_` | session | `res_` | resource |
| `vlt_` | vault | `tsk_` | task |
| `fld_` | folder | `job_` | job |
| `fil_` | file (a Markdown note is a file) | `bak_` | backup |
| `ver_` | file version | `rst_` | restore |
| `upl_` | upload session | `evt_` | audit/activity event |
| `obj_` | storage object (internal, hidden bytes) | `wkr_` | worker credential |
| `ign_` | Ignis session | `syn_` | sync token |

### 1.3 Authentication classes

| Tag | Meaning |
|---|---|
| `[public]` | No authentication. |
| `[session]` | Valid user session (cookie or bearer). Reads. |
| `[session+csrf]` | As above, state-changing. Cookie requests also need `X-CSRF-Token` and an allowed `Origin`. Bearer requests skip CSRF. |
| `[owner]` | Session user with role `owner`. |
| `[worker]` | Worker credential (`Authorization: Bearer wk_…`) — see `worker-protocol.md`. |
| `[sync]` | Scoped sync token (`Authorization: Bearer syn_…`), for one vault. |

Authorization rule for every `[session]` route: the user id comes only from the session. Any `user_id` / `owner_id` in a request body is rejected. Every query is scoped by ownership or membership; a resource you may not see returns **404**, not 403 (no existence leak).

### 1.4 Success envelopes

Single resource: `{ "data": { … } }`

List:

```json
{
  "data": [ { "id": "fil_01J…" } ],
  "page": { "limit": 50, "next_cursor": "eyJ…", "has_more": true }
}
```

Mutations return the full updated resource. `DELETE` returns `204` with no body unless noted.

### 1.5 Pagination

- Cursor-based. `limit` (1–200, default 50) and `cursor` (opaque, from `next_cursor`).
- `sort` uses an allow-list per route, form `field:asc|desc`, default `updated_at:desc` (ties broken by `id`).
- Cursors encode sort key + id and are bound to the same filters; reusing a cursor with different filters or sort returns `invalid_cursor`.
- No total counts in list responses (they cost D1 rows read). Totals come from `/usage` counters or `?include=count` on routes that explicitly allow it.
- Incremental sync uses `updated_since` (timestamp) on lists, and the per-vault change feed in section 12 for exact sync.

### 1.6 Errors

```json
{
  "error": {
    "code": "validation_failed",
    "message": "Request body failed validation.",
    "request_id": "req_01J…",
    "details": [ { "field": "path", "issue": "contains_parent_segment" } ]
  }
}
```

`code` is a stable machine string; `message` is human text and is never parsed by clients. No stack traces, SQL, tokens, Telegram identifiers or file-system paths ever appear in errors. See section 15 for the code catalogue.

### 1.7 Concurrency, idempotency

- Notes and files carry `revision` (integer, +1 per content/metadata change) and `ETag: "r<revision>"`.
- `PUT/PATCH/DELETE` on notes, files and folders **require** `If-Match`. Missing → `428 precondition_required`. Mismatch → `412 revision_conflict` with the current resource in `error.details.current`.
- `POST` creating resources accepts `Idempotency-Key` (≤ 128 chars). The same key + same body within 24 h returns the original response; same key + different body → `409 idempotency_conflict`. Required for `POST /uploads/:id/complete`, `/imports`, `/exports`, `/backups`, `/restores`.

### 1.8 Delete semantics (safety)

- `DELETE` on notes, files, folders = **soft delete** (moves to trash; `deleted_at` set).
- `POST …/restore` undoes it.
- Permanent deletion: `DELETE …?permanent=true` with header `X-Confirm: <resource id>`; owner only; audit-logged. Even then, stored **bytes are not removed in Phase 1** (garbage collection is disabled until a retention policy is explicitly approved).

### 1.9 Rate limiting and budgets

- Response headers on limited routes: `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (seconds).
- `429 rate_limited` includes `Retry-After`.
- When the daily platform budget is exhausted (D1 rows, requests), mutating routes return `429 daily_budget_exhausted` with `Retry-After` set to seconds until 00:00 UTC; reads may still work. Jobs pause instead of failing.

### 1.10 Versioning and compatibility

- Additive changes (new optional fields, new routes) do not bump the version. Breaking changes → `/api/v2`.
- Clients must ignore unknown **response** fields.
- Contract changes are recorded in `docs/contract-changelog.md` (create when implementation starts). A machine-readable `openapi.yaml` should be generated from this contract in Phase 0 and used for contract tests by the frontend and worker repos.

### 1.11 Limits (configurable defaults)

| Item | Default |
|---|---|
| JSON request body | 1 MiB |
| Inline note content | 512 KiB |
| Upload part | ≤ 16 MiB |
| Path | ≤ 1,024 bytes, segment ≤ 255 bytes |
| Tags per item | 50 |
| List `limit` max | 200 |

### 1.12 Phases

Every route below is tagged **P0** (foundation), **P1** (files, Telegram, worker, import/export), **P2** (backup/restore, sync, search), **P3** (Ignis, additional users). Unimplemented routes return `501 not_implemented`.

---

## 2. Authentication and sessions

Browser flow assumes the **same-origin proxy** decision (research doc D1): the browser talks to the Next.js origin, which forwards `/api/*` to the Worker; cookies are first-party.

Cookie: `__Host-os_session` (`HttpOnly; Secure; Path=/; SameSite=Lax`). Only a hash of the token is stored server-side.

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `POST /auth/login` | public | P0 | Create a session. |
| `POST /auth/logout` | session+csrf | P0 | Revoke the current session. |
| `GET /auth/session` | session | P0 | Current session + CSRF token. |
| `GET /auth/sessions` | session | P0 | List my active sessions. |
| `DELETE /auth/sessions/:id` | session+csrf | P0 | Revoke one session (or `all_other`). |
| `POST /auth/password` | session+csrf | P0 | Change password; revokes other sessions. |

There is **no** registration route and **no** HTTP bootstrap route (see 2.6).

### 2.1 `POST /auth/login`

```json
{ "username": "owner", "password": "…", "transport": "cookie" }
```

`transport`: `cookie` (default; sets cookie, never returns the secret) or `bearer` (returns the token once, for non-browser clients).

`200`:

```json
{
  "data": {
    "session": { "id": "ses_01J…", "expires_at": "2027-01-04T09:30:00.000Z", "created_at": "2026-12-21T09:30:00.000Z" },
    "user": { "id": "usr_01J…", "username": "owner", "role": "owner" },
    "csrf_token": "c5d9…"
  }
}
```

Errors: `401 invalid_credentials` (identical for unknown user and wrong password, with equalized timing), `429 rate_limited` (login throttling: per username + per IP hash, exponential lockout, global ceiling; counters live in D1 and count toward the write budget).

Session policy (proposed): absolute lifetime 14 days, idle timeout 7 days, `last_seen_at` refreshed at most every 10 minutes.

### 2.2 `GET /auth/session`

`200` as above (no secrets). `401 unauthenticated` / `401 session_expired`.

### 2.3 `POST /auth/password`

```json
{ "current_password": "…", "new_password": "…" }
```

`204`. Errors: `401 invalid_credentials`, `422 weak_password` (min length **14** characters, passphrases encouraged; denylist of common passwords). Longer minimum compensates for the lower iteration count forced by Workers (section 16).

### 2.4 Security headers

`Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` on all authenticated responses, `Referrer-Policy: no-referrer`.

### 2.5 CORS and Origin

- Allow-list from configuration (`ALLOWED_ORIGINS`). Credentials allowed only for listed origins; no wildcard.
- State-changing requests with a cookie require `Origin` in the allow-list, else `403 origin_not_allowed`.

### 2.6 Owner bootstrap (local script, no HTTP route)

Decision (owner-approved): the first owner account is created by a **local setup script**, not by an API call.

- `scripts/bootstrap-owner.mjs` (to be written in the API repo) runs on the owner's machine. It prompts for username and password (no echo), derives the password hash **with the exact algorithm and iteration count the Worker uses to verify**, generates a salt, and writes a SQL file `bootstrap-owner.sql` containing a single `INSERT` into `users`. It prints the SHA-256 of the SQL file so the owner can compare.
- The owner applies it explicitly: `wrangler d1 execute <db> --file bootstrap-owner.sql` (local first, remote only with the owner's approval). The script never contacts Cloudflare itself and never stores the password.
- The script refuses to emit SQL if the chosen parameters exceed what the Worker can verify (section 16).
- The SQL uses `INSERT … WHERE NOT EXISTS (SELECT 1 FROM users)` so it cannot create a second owner or overwrite one.
- No bootstrap secret exists in the Worker, so there is nothing to leak or forget to disable.
- Password reset is the same script with an explicit `--reset-owner` flag that emits an `UPDATE` and a statement revoking all sessions. It requires the owner's access to D1, which is the correct trust boundary.

---

## 3. Users and permissions

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `GET /users/me` | session | P0 | Profile. |
| `PATCH /users/me` | session+csrf | P0 | Update `display_name`, `preferences`. |
| `GET /users` | owner | P3 | List users (reserved). |
| `POST /users` | owner | P3 | Invite/create user (reserved; owner-approved only). |
| `GET /vaults/:id/members` | session | P3 | Reserved. |
| `PUT /vaults/:id/members/:user_id` | owner of vault | P3 | Reserved. |

Roles: `owner` (system), vault-level `owner | editor | viewer` (P3). In P0–P2 every vault belongs to exactly one user and only that user has access.

`GET /users/me`:

```json
{ "data": { "id": "usr_01J…", "username": "owner", "display_name": "Owner", "role": "owner",
            "preferences": { "theme": "dark" }, "created_at": "…" } }
```

Never returned: password hash, session tokens, worker secrets.

---

## 4. Vaults, folders, notes

### 4.1 Model

- A **vault** is a named tree. Entries are **folders** and **files**; a **note** is a file whose name ends in `.md`. `/notes/:id` and `/files/:id` accept the same `fil_` id.
- The tree is stored as `parent_id` + `name`; `path` is derived and returned for convenience (`/Projects/a.md`, always with a leading slash, `/` separator).
- Bytes of Markdown are stored exactly as sent. The API never normalizes line endings, rewrites frontmatter, rewrites links, or changes filenames. Hidden files and `.obsidian/**` are ordinary files.
- Name rules: no NUL, no `/` inside a segment, segment not `.` or `..`, not empty, ≤ 255 bytes. Unicode is stored as given (no normalization). Two siblings whose names differ only by case or normalization form are accepted but flagged with `warnings: ["case_collision"]` so exports can handle them.

### 4.2 Vaults

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `GET /vaults` | session | P0 | List. |
| `POST /vaults` | session+csrf | P0 | Create empty vault. |
| `GET /vaults/:id` | session | P0 | Detail with counters. |
| `PATCH /vaults/:id` | session+csrf | P0 | Rename, description, settings. |
| `DELETE /vaults/:id` | session+csrf | P0 | Soft delete (trash) the vault. |
| `POST /vaults/:id/restore` | session+csrf | P0 | Undo. |
| `GET /vaults/:id/entries` | session | P0 | List children of a folder. |
| `POST /vaults/:id/folders` | session+csrf | P0 | Create folder (and missing parents with `?parents=true`). |
| `GET /vaults/:id/notes` | session | P0 | List notes with filters. |
| `POST /vaults/:id/notes` | session+csrf | P0 | Create note. |

`POST /vaults`:

```json
{ "name": "obs-web-imported", "description": "Imported copy of obs-web" }
```

`201`:

```json
{ "data": { "id": "vlt_01J…", "name": "obs-web-imported", "description": "…",
            "counts": { "notes": 0, "files": 0, "folders": 0 },
            "bytes": { "inline": 0, "stored": 0 }, "change_seq": 0,
            "created_at": "…", "updated_at": "…", "deleted_at": null } }
```

`GET /vaults/:id/entries?parent=fld_…|root&sort=name:asc&cursor=…`

```json
{ "data": [
    { "id": "fld_01J…", "kind": "folder", "name": "Projects", "path": "/Projects", "revision": 1, "updated_at": "…" },
    { "id": "fil_01J…", "kind": "file", "name": "today.md", "path": "/today.md", "size": 412, "mime_type": "text/markdown",
      "revision": 7, "is_note": true, "storage": "inline", "updated_at": "…" } ],
  "page": { "limit": 50, "next_cursor": null, "has_more": false } }
```

`GET /vaults/:id/notes` filters: `folder`, `tag`, `q_title` (prefix), `updated_since`, `include_deleted`.

### 4.3 Notes

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `GET /notes/:id` | session | P0 | Metadata + content. |
| `PUT /notes/:id` | session+csrf | P0 | Replace content (`If-Match`). |
| `PATCH /notes/:id/meta` | session+csrf | P0 | Save `color` and/or `lock` (`{salt,hash}` or `null`) without changing `updated_at`. Note reads return `color`, `lock_salt`, `lock_hash` (null = never set, "" = cleared). The lock hides a note on screen; it does not encrypt it. |
| `PATCH /notes/:id/vault` | session+csrf | P0 | Move to another of your vaults with `{vault_id}` (204). Keeps the id, highlights, colour, lock, homepage copy and `updated_at`; clears `folder` (`""`) and `sort` (`0`). 404 for a note or vault you do not own, 409 if the target has a note with the same title (ignoring case), 422 without `vault_id`. Guests are refused. |
| `PATCH /notes/:id` | session+csrf | P0 | Rename / move / metadata only (`If-Match`). |
| `DELETE /notes/:id` | session+csrf | P0 | Soft delete (`If-Match`). |
| `POST /notes/:id/restore` | session+csrf | P0 | Undo delete. |
| `GET /notes/:id/versions` | session | P0 | Version list. |
| `GET /notes/:id/versions/:version_id` | session | P0 | One version with content. |
| `POST /notes/:id/versions/:version_id/restore` | session+csrf | P0 | New revision whose content equals that version. |
| `GET /notes/:id/links` | session | P2 | Outgoing links (index). |
| `GET /notes/:id/backlinks` | session | P2 | Incoming links (index). |

`POST /vaults/:id/notes`:

```json
{ "path": "/Daily/2026-12-21.md", "content": "---\ntags: [daily]\n---\n# Monday\n", "create_parents": true }
```

`201`:

```json
{ "data": {
    "id": "fil_01J…", "vault_id": "vlt_01J…", "name": "2026-12-21.md", "path": "/Daily/2026-12-21.md",
    "kind": "file", "is_note": true, "mime_type": "text/markdown",
    "content": "---\ntags: [daily]\n---\n# Monday\n",
    "size": 34, "content_sha256": "9f2c…", "revision": 1,
    "tags": ["daily"], "storage": "inline",
    "created_at": "…", "updated_at": "…", "deleted_at": null } }
```

Response header `ETag: "r1"`.

`PUT /notes/:id` with `If-Match: "r1"`:

```json
{ "content": "…new text…", "expected_sha256": "9f2c…", "message": "edit from web" }
```

- `expected_sha256` (optional) is the SHA-256 of the content the client based its edit on; mismatch → `412 revision_conflict`.
- Content over 512 KiB → `413 payload_too_large` with `details.use = "uploads"`.
- A new version row is created only if content changed; identical content is a no-op (`200`, same revision). Version retention: all versions kept in Phase 0–2 (no automatic pruning).

`tags` are a **read-only index** derived from frontmatter and inline `#tags`. The index is rebuilt on save when the note is ≤ 256 KiB; larger notes are indexed by a P2 `index` job (10 ms CPU limit). The Markdown itself is never modified.

Version resource:

```json
{ "id": "ver_01J…", "file_id": "fil_01J…", "revision": 6, "size": 410, "content_sha256": "…",
  "source": "web|import|restore|sync", "message": "edit from web", "created_at": "…" }
```

### 4.4 Folders

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `GET /folders/:id` | session | P0 | Detail. |
| `PATCH /folders/:id` | session+csrf | P0 | Rename / move (`If-Match`). O(1) writes by design. |
| `DELETE /folders/:id` | session+csrf | P0 | Soft delete subtree (`If-Match`); large trees run as a job (`202` with `job`). |

### 4.5 Tags and search

| Method & path | Auth | Phase |
|---|---|---|
| `GET /tags?vault_id=` | session | P2 |
| `GET /search?q=&vault_id=&limit=` | session | P2 (needs spike S7: FTS5) |

---

## 5. Files, attachments, versions, uploads

### 5.1 Files

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `GET /files` | session | P1 | List (filters: `vault_id`, `folder`, `path_prefix`, `mime_type`, `updated_since`, `include_deleted`). |
| `GET /files/:id` | session | P1 | Metadata (never storage refs). |
| `PATCH /files/:id` | session+csrf | P1 | Rename / move (`If-Match`). |
| `DELETE /files/:id` | session+csrf | P1 | Soft delete (`If-Match`). |
| `POST /files/:id/restore` | session+csrf | P1 | Undo. |
| `GET /files/:id/download` | session | P1 | Bytes. Supports `?version=ver_…`, `Range`, `If-None-Match`. |
| `GET /files/:id/versions` | session | P1 | Version list. |
| `POST /files/:id/versions/:version_id/restore` | session+csrf | P1 | Restore. |

File resource:

```json
{ "id": "fil_01J…", "vault_id": "vlt_01J…", "name": "diagram.png", "path": "/attachments/diagram.png",
  "kind": "file", "is_note": false, "mime_type": "image/png", "size": 482113, "content_sha256": "…",
  "revision": 2, "storage": "telegram", "integrity": "verified",
  "created_at": "…", "updated_at": "…", "deleted_at": null }
```

`storage`: `inline` or `provider` name. `integrity`: `pending | uploaded | verified | failed`. A file whose latest version is not `verified` is returned with its integrity state; clients must display it. Download of an unverified or failed version returns `409 integrity_not_verified` unless `?allow_unverified=true`.

`GET /files/:id/download`:

- Headers: `Content-Type` from stored MIME (`application/octet-stream` if unknown), `Content-Disposition: attachment; filename*=UTF-8''…` (inline only for an allow-list of safe image types), `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, `ETag: "<sha256>"`.
- `Range` is honoured at chunk granularity. Responses spanning more chunks than the subrequest budget allows return `206` with fewer bytes; clients continue from the next offset.
- Telegram identifiers never appear in headers, bodies or redirects. The browser never receives a URL that points to Telegram.

### 5.2 Uploads (Telegram-backed files and large Markdown)

Browser → API (relay) → provider. Small notes use `POST /vaults/:id/notes` instead.

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `POST /uploads` | session+csrf | P1 | Create an upload session. |
| `GET /uploads/:id` | session | P1 | Status and missing parts. |
| `PUT /uploads/:id/parts/:n` | session+csrf | P1 | Upload part `n` (1-based). Binary body. |
| `POST /uploads/:id/complete` | session+csrf | P1 | Finalize and verify. Idempotency-Key required. |
| `DELETE /uploads/:id` | session+csrf | P1 | Abort. |

`POST /uploads`:

```json
{ "vault_id": "vlt_01J…", "path": "/attachments/scan.pdf", "size": 41943040,
  "sha256": "ab12…", "mime_type": "application/pdf",
  "intent": "create", "base_revision": null, "purpose": "file" }
```

`intent`: `create` (path must not exist) | `new_version` (requires `file_id` + `base_revision`). `purpose`: `file` (default) | `import_archive` (P1, see section 8).

`201`:

```json
{ "data": { "id": "upl_01J…", "state": "open", "part_size": 16777216, "parts_total": 3,
            "parts_received": [], "expires_at": "2026-12-22T09:30:00.000Z", "dedupe": false } }
```

- If an object with the same `sha256` and `size` is already `verified`, `dedupe` is `true` and `POST …/complete` can be called immediately with no parts.
- `PUT /uploads/:id/parts/:n`: raw body, `Content-Type: application/octet-stream`, header `X-Part-SHA256` (required), part length must equal `part_size` (last part: remainder). Re-sending a received part with the same hash is a no-op (`200`). Wrong hash → `422 integrity_mismatch`.
- `POST …/complete` → `200` with the file resource. The server marks the version `verified` only after provider upload plus verification (research doc T2). Failure → `502 storage_provider_error` or `422 integrity_mismatch`; no file record is created.
- Sessions that are not completed expire (24 h) and their parts are queued for cleanup (cleanup is a no-op in Phase 1: bytes are not deleted, only unreferenced).

---

## 6. Bookmarks, resources, tasks

Standard CRUD; list responses use the common pagination. All use `If-Match` on `PATCH/DELETE`. Soft delete as in 1.8.

### 6.1 Bookmarks (P0)

| Method & path | Auth |
|---|---|
| `GET /bookmarks` | session |
| `POST /bookmarks` | session+csrf |
| `GET /bookmarks/:id` | session |
| `PATCH /bookmarks/:id` | session+csrf |
| `DELETE /bookmarks/:id` | session+csrf |

Filters: `tag`, `q` (prefix on title), `folder`, `archived`, `updated_since`.

```json
{ "id": "bkm_01J…", "url": "https://example.com/a", "title": "Example", "description": "…",
  "tags": ["reading"], "folder": "Inbox", "favicon_url": null, "archived": false,
  "revision": 1, "created_at": "…", "updated_at": "…" }
```

`POST` accepts `{ "url", "title?", "description?", "tags?", "folder?" }`. URL validation: scheme `http|https` only, ≤ 2,048 chars, no credentials in URL. **The API never fetches the URL synchronously.** Optional metadata fetching is a P2 job type `bookmark_metadata`, with SSRF protection (resolve DNS, block private/loopback/link-local/metadata IP ranges, no redirects to blocked targets, size and time limits, `http|https` on ports 80/443 only).

### 6.2 Resources (P0)

A resource is a curated reference item: a link, a stored file, a note reference or plain text.

| Method & path | Auth |
|---|---|
| `GET /resources` | session |
| `POST /resources` | session+csrf |
| `GET /resources/:id` | session |
| `PATCH /resources/:id` | session+csrf |
| `DELETE /resources/:id` | session+csrf |

```json
{ "id": "res_01J…", "type": "link|file|note|text", "title": "Cheatsheet",
  "url": null, "file_id": "fil_01J…", "note_id": null, "text": null,
  "tags": ["cheatsheet"], "collection": "Reference", "revision": 1, "created_at": "…", "updated_at": "…" }
```

Exactly one of `url | file_id | note_id | text` must be set, matching `type`. `file_id`/`note_id` must belong to the caller.

### 6.3 Tasks (P0)

| Method & path | Auth |
|---|---|
| `GET /tasks` | session |
| `POST /tasks` | session+csrf |
| `GET /tasks/:id` | session |
| `PATCH /tasks/:id` | session+csrf |
| `DELETE /tasks/:id` | session+csrf |

Filters: `status`, `priority`, `due_before`, `due_after`, `tag`, `note_id`, `updated_since`.

```json
{ "id": "tsk_01J…", "title": "Review import report", "notes": "…",
  "status": "todo|in_progress|done|cancelled", "priority": "none|low|medium|high",
  "due_at": "2026-12-24T00:00:00.000Z", "completed_at": null, "note_id": null,
  "tags": [], "sort_order": 1024, "revision": 1, "created_at": "…", "updated_at": "…" }
```

`completed_at` is set by the server when `status` becomes `done`. Recurrence is reserved (`recurrence: null`).

---

## 7. Storage

The storage layer is a provider-independent interface internally. Externally the API exposes only state and counts.

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `GET /storage` | session | P1 | Provider status and object counters. |
| `GET /storage/providers` | owner | P1 | Configured providers (no secrets, no identifiers). |
| `POST /storage/verify` | session+csrf | P2 | Create an integrity-verification job (scope: vault, file, or all). |
| `GET /storage/objects/:id` | owner | P1 | Object state (size, hash, chunk count, integrity, timestamps). |

`GET /storage`:

```json
{ "data": {
    "providers": [ { "name": "telegram", "role": "primary", "state": "ok",
                     "last_checked_at": "…", "last_error_code": null } ],
    "objects": { "pending": 0, "uploaded": 2, "verified": 1840, "failed": 0 },
    "durability": { "single_copy": 1840, "replicated": 0, "note": "Telegram is best-effort; replicated means 2+ providers" },
    "bytes": { "verified": 523456789, "source": "measured" },
    "inline": { "bytes": 18234567, "limit_bytes": 314572800, "source": "measured" } } }
```

Object resource fields: `size`, `sha256`, `parts_total`, `integrity` (`pending | uploaded | size_checked | hash_verified | failed`), `durability` (`single_copy | replicated`), `replicas: [{ provider, state, verified_at }]`. Provider names are fine to expose; provider references are not.

`GET /storage/objects/:id` never returns `chat_id`, `message_id`, `file_id`, `file_unique_id`, bot tokens, or provider URLs.

### 7.1 Storage provider interface (internal, informational)

TypeScript-level contract that any provider (Telegram first) must implement:

| Method | Requirements |
|---|---|
| `put(stream, {size, sha256, partIndex, total})` | Returns opaque provider reference + provider-reported size. Retries only on idempotent-safe failures. |
| `get(ref, {range})` | Streams bytes; maps provider limits to typed errors. |
| `stat(ref)` | Size and existence. |
| `verify(ref, {sha256})` | Level 1 `size_checked`, level 2 `hash_verified` (re-download and hash). Returns the level reached. |
| `delete(ref)` | Optional; may return `unsupported` or `unsafe`. Never invoked in Phase 1. |
| `copy(ref)` | Optional. |
| `capabilities()` | `max_part_bytes`, `max_download_part_bytes`, `can_delete`, `can_list`, `rate_hint`, `durability_class` (`best_effort | durable`). Telegram is `best_effort` and `can_delete` is effectively false for old messages (a 48-hour limit is reported by mirrors of the Bot API docs; unconfirmed). |

**Replicas.** An object has one or more `storage_replicas` rows `(object_id, provider, provider_ref, state, verified_at)`. Reads try replicas in a configured order; a failed read on one replica may fall back to the next. Writing to a second provider is a `replicate` job (reserved type). Phase 1 implements only the Telegram provider but the table and interface exist from the first migration, so adding a provider requires no schema change.

---

## 8. Import and export (job-backed)

Both are typed façades over jobs (section 10). The worker side is in `worker-protocol.md`.

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `POST /imports` | session+csrf | P1 | Create import job + archive upload session. |
| `POST /imports/:id/start` | session+csrf | P1 | Start after the archive upload completes. |
| `GET /imports/:id` | session | P1 | Job view. |
| `GET /imports/:id/report` | session | P1 | Result report (paginated warnings). |
| `POST /exports` | session+csrf | P1 | Create export job. |
| `GET /exports/:id` | session | P1 | Job view. |
| `GET /exports/:id/download` | session | P1 | Stream the ZIP (only when `succeeded` and not expired). |
| `DELETE /exports/:id` | session+csrf | P1 | Expire early (archive object is unreferenced, not deleted). |

### 8.1 `POST /imports`

```json
{ "target": { "mode": "new_vault", "vault_name": "obs-web-imported" },
  "archive": { "size": 734003200, "sha256": "…", "format": "zip" },
  "options": { "include_hidden": true, "include_git": false, "symlinks": "skip",
               "duplicate_policy": "dedupe_by_sha256" } }
```

- Phase 1 supports **`mode: "new_vault"` only**. Importing into an existing vault is rejected (`422 unsupported_mode`) until a merge design is approved. This guarantees an existing vault (including `obs-web`) cannot be modified or overwritten by an import.
- Header `Idempotency-Key` required.

`202`:

```json
{ "data": { "job": { "id": "job_01J…", "type": "vault_import", "status": "awaiting_input" },
            "upload": { "id": "upl_01J…", "part_size": 16777216, "parts_total": 44, "parts_received": [] } } }
```

The client uploads the archive with section 5.2 (`purpose: "import_archive"`; the session was created for it). Then `POST /imports/:id/start` → `202`, job becomes `queued`. If the worker is not running, the job stays `queued`; the UI should say so (it can read `worker.last_seen_at` from `GET /jobs/:id`).

### 8.2 Import report

```json
{ "data": { "vault_id": "vlt_01J…", "totals": { "entries": 10432, "files": 10211, "folders": 221,
            "inline_notes": 4120, "stored_files": 6091, "duplicates_skipped": 63, "bytes": 734003200 },
            "skipped": [ { "path": "/link-to-etc", "reason": "symlink" } ],
            "warnings": [ { "path": "/a.md", "code": "case_collision" } ],
            "verification": { "level": "hash_verified", "manifest_sha256": "…", "mismatches": 0 } },
  "page": { "limit": 100, "next_cursor": null, "has_more": false } }
```

### 8.3 `POST /exports`

```json
{ "vault_id": "vlt_01J…", "include_versions": false, "include_trash": false, "format": "zip" }
```

`202` with job. On success the job result contains `archive: { size, sha256, expires_at }`. Default expiry 7 days. The ZIP preserves directory structure, hidden files and `.obsidian/`; paths are byte-exact as stored; contents are the stored bytes (no rewriting). A `MANIFEST.sha256` file is added at the archive root listing every path and checksum.

---

## 9. Backup and restore

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `POST /backups` | owner | P2 | Create backup job. |
| `GET /backups` | owner | P2 | History. |
| `GET /backups/:id` | owner | P2 | Summary. |
| `GET /backups/:id/manifest` | owner | P2 | Stream manifest JSON (download for off-site copy). |
| `POST /backups/:id/verify` | owner | P2 | Create verification job. |
| `DELETE /backups/:id` | owner | P2 | Remove record. Requires header `X-Confirm: <bak id>`; bytes untouched. |
| `GET /backups/policy` | owner | P2 | Retention policy (display only in Phase 2). |
| `PUT /backups/policy` | owner | P2 | Set policy. **Automatic pruning stays off**; policy only warns. |
| `POST /restores` | owner | P2 | Create restore job. |
| `GET /restores/:id` | owner | P2 | Job view. |

`POST /backups`:

```json
{ "scope": "full", "vault_ids": null, "note": "before reorganising" }
```

`scope`: `metadata` (D1 export only) or `full` (metadata + object/chunk reference map). A `full` backup contains **everything that lives only in D1**, including **inline note bodies and all inline versions** (draft.1 wrongly omitted these), plus the object ↔ replica ↔ chunk reference map with checksums. It does **not** contain bytes that live in a storage provider (Telegram chunks); those are referenced. The backup is therefore only as durable as the provider copies it points to, which is why the owner-downloadable archive (`POST /exports`, which includes file bytes) is the recommended off-site copy, and why a second provider is a requirement (`architecture-decisions.md`).

Backup summary:

```json
{ "id": "bak_01J…", "scope": "full", "state": "succeeded", "schema_version": 3,
  "counts": { "vaults": 2, "files": 10211, "versions": 14102, "inline_bodies": 4120, "objects": 6091, "chunks": 6490 },
  "includes": { "inline_content": true, "provider_bytes": false },
  "manifest": { "size": 18234567, "sha256": "…", "object_state": "verified" },
  "anchor": { "pinned": true, "off_site_downloaded_at": null },
  "created_at": "…", "verified_at": null }
```

`anchor.pinned` reflects the proposed recovery anchor (research doc section 6); it is `false` until spike S3 confirms the mechanism.

`POST /restores`:

```json
{ "backup_id": "bak_01J…", "mode": "dry_run" }
```

`mode`: `dry_run` (validate manifest, check every referenced object is still retrievable, report) or `into_new_vaults` (re-create vaults from the manifest under new ids; never overwrites existing data). Whole-system disaster recovery into an empty D1 is an **operator runbook**, not an API route (documented in `worker-protocol.md`, section 12).

---

## 10. Jobs

Common job resource for all types:

```json
{ "id": "job_01J…", "type": "vault_import", "status": "running", "phase": "uploading",
  "created_by": "usr_01J…", "created_at": "…", "updated_at": "…",
  "started_at": "…", "finished_at": null,
  "progress": { "total_items": 10432, "completed_items": 3120, "failed_items": 2,
                "bytes_total": 734003200, "bytes_done": 211000000, "percent": 29.9,
                "message": "Uploading attachments" },
  "attempt": 1, "max_attempts": 5, "retry_count": 0, "run_after": null,
  "cancel_requested": false,
  "error": null,
  "result": null,
  "worker": { "last_seen_at": "…", "lease_expires_at": "…" },
  "poll_after_ms": 3000 }
```

- `type`: `vault_import | vault_export | backup | restore | reindex` in contract 1.0.0. Other types are later additions.
- `status`: `awaiting_input | queued | running | paused | cancelling | cancelled | succeeded | failed`.
- `phase`: type-specific string (e.g. `scanning`, `uploading`, `verifying`, `committing`).
- `paused` always has `pause_reason` (`daily_budget | owner_request`).
- `checkpoint` is internal; clients see only progress.
- `error`: `{ "code", "message", "retryable", "at" }`.
- `result`: type-specific, set only on `succeeded`.

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `GET /jobs` | session | P1 | List (`status`, `type`, `created_since`). |
| `POST /jobs` | session+csrf | P1 | Create a **user-creatable** job (`bulk_download`, `index`, `verify_integrity`, `bookmark_metadata`). Import/export/backup/restore use their own routes. |
| `GET /jobs/:id` | session | P1 | Full job. |
| `POST /jobs/:id/cancel` | session+csrf | P1 | Request cancellation. |
| `POST /jobs/:id/retry` | session+csrf | P1 | Re-queue a `failed` job (resets attempts). |
| `GET /jobs/:id/progress` | session | P1 | Lightweight progress only; supports `ETag`/`If-None-Match` (`304` is cheap). |
| `GET /jobs/:id/events` | session | P1 | Bounded log of notable events (state changes, failures), paginated. |

`POST /jobs/:id/cancel` → `202` with the job in `cancelling` (or `cancelled` immediately if still `queued`/`awaiting_input`). Cancelling a `succeeded`/`failed` job → `409 job_state_conflict`. Cancellation is cooperative: the worker sees `cancel_requested` in its next heartbeat and acknowledges; partial effects of an import remain in the (new) vault and are described in the result, and the vault is flagged `import_incomplete`.

Frontend polling guidance: use `GET /jobs/:id/progress` every `poll_after_ms` (server-suggested; backs off to 10 s when idle, 30 s when `queued`). Never poll faster than 2 s. Progress survives closing the tab; any later session can read the job.

---

## 11. Usage, activity, audit

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `GET /usage` | session | P0 (counters), P1 (storage) | Current counters. |
| `GET /usage/history?from=&to=&granularity=day` | session | P1 | Daily series. |
| `GET /usage/limits` | session | P0 | Platform budgets and how close we are. |
| `GET /activity` | session | P0 | User-facing event feed. |
| `GET /audit-events` | owner | P0 | Security/audit log. |

Every numeric value in usage responses is wrapped:

```json
{ "value": 523456789, "unit": "bytes", "source": "measured", "as_of": "2026-12-21T09:30:00.000Z" }
```

`source` is one of: `measured` (counted by this API), `derived` (computed from measured values), `configured` (a limit set in config), `documented` (a vendor limit copied from docs, with `doc_date`), `unavailable` (we cannot know). **Estimates are never labelled `measured`.** Provider-side usage (Cloudflare analytics, Telegram) is `unavailable` unless a real data source is wired in later.

`GET /usage`:

```json
{ "data": {
    "stored_bytes": { "value": 523456789, "unit": "bytes", "source": "measured", "as_of": "…" },
    "inline_bytes": { "value": 18234567, "unit": "bytes", "source": "measured", "as_of": "…" },
    "files": { "value": 10211, "unit": "count", "source": "measured", "as_of": "…" },
    "vaults": { "value": 2, "unit": "count", "source": "measured", "as_of": "…" },
    "uploads_today": { "value": 14, "unit": "count", "source": "measured", "as_of": "…" },
    "downloads_today": { "value": 31, "unit": "count", "source": "measured", "as_of": "…" },
    "jobs": { "queued": 0, "running": 1, "failed_7d": 0, "source": "measured" },
    "backup_bytes": { "value": 18234567, "unit": "bytes", "source": "measured", "as_of": "…" },
    "provider_operations_today": { "telegram": { "uploads": 40, "downloads": 31, "errors": 1, "source": "measured" } } } }
```

`GET /usage/limits`:

```json
{ "data": [
    { "name": "d1_rows_written_per_day", "limit": 100000, "used_today": { "value": 8123, "source": "measured" },
      "limit_source": "documented", "doc_date": "2026-12-21", "resets_at": "2026-12-22T00:00:00.000Z" },
    { "name": "worker_requests_per_day", "limit": 100000, "used_today": { "value": 5521, "source": "measured" },
      "limit_source": "documented", "doc_date": "2026-12-21", "resets_at": "2026-12-22T00:00:00.000Z" } ] }
```

Counters are maintained incrementally in a small `usage_counters` table (not computed by scanning, to protect the rows-read budget). The API's own counts of its requests and D1 `rows_written` may differ from Cloudflare's billing view; the response says so via `source`.

Activity event:

```json
{ "id": "evt_01J…", "type": "note.updated", "actor": "usr_01J…", "subject": { "type": "note", "id": "fil_01J…" },
  "summary": "Updated /Daily/2026-12-21.md", "at": "…" }
```

Audit events (owner) add `ip_hash`, `user_agent_family`, `request_id`, `outcome`. IPs are stored as a keyed hash. Secrets, passwords and tokens are never written to events (redaction tested).

---

## 12. Sync (incremental change feed)

Used by the Ignis session agent and any future offline client. Keeps vault bytes exact.

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `POST /vaults/:id/sync-tokens` | session+csrf | P2 | Mint a scoped token (`syn_…`, TTL ≤ 4 h, one vault). |
| `DELETE /sync-tokens/:id` | session+csrf | P2 | Revoke. |
| `GET /vaults/:id/sync/manifest` | session or sync | P2 | Full tree snapshot, paginated: `{path, kind, file_id, revision, size, sha256}` plus the current `change_seq`. |
| `GET /vaults/:id/sync/changes?since=<change_seq>` | session or sync | P2 | Ordered changes since a sequence number. |
| `POST /vaults/:id/sync/push` | session or sync | P2 | Batch of operations with base revisions. |
| `GET /vaults/:id/sync/files/:file_id` | session or sync | P2 | Bytes (same chunk rules as download). |

`change_seq` is a per-vault monotonically increasing integer written inside the same D1 batch as each mutation. Change record:

```json
{ "seq": 4821, "op": "upsert|rename|delete", "file_id": "fil_01J…", "path": "/a.md", "revision": 8, "sha256": "…", "at": "…" }
```

`POST …/push` body (max 100 ops or 1 MiB):

```json
{ "ops": [ { "op": "upsert", "path": "/a.md", "base_revision": 7, "content": "…", "sha256": "…" },
           { "op": "delete", "file_id": "fil_01J…", "base_revision": 3 } ] }
```

Per-op results are returned with `status: applied | conflict | rejected`. A `conflict` never overwrites: the server stores nothing for that op and returns the current revision; the agent creates a conflict copy (see `ignis-integration.md`). Large files go through section 5.2 uploads first, then are referenced by `upload_id` in the op.

---

## 13. Ignis sessions (P3, reserved)

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `POST /ignis/sessions` | session+csrf | P3 | Request a session for one vault: `{ "vault_id", "host": "local|codespace" }`. |
| `GET /ignis/sessions/:id` | session | P3 | State (`requested | starting | ready | syncing | stopping | stopped | failed`), last sync info. |
| `POST /ignis/sessions/:id/launch` | session+csrf | P3 | Returns a one-time `launch_url` (token, TTL 60 s). |
| `POST /ignis/sessions/:id/stop` | session+csrf | P3 | Request final flush and shutdown. |
| `GET /ignis/forward-auth` | gateway secret | P3 | Called by the Ignis host's reverse proxy to validate a launch cookie. |

Details, trust boundaries and conflict handling are in `ignis-integration.md`. These routes stay `501` until the Ignis spikes pass.

---

## 14. Worker credentials and worker routes

Owner-managed credentials:

| Method & path | Auth | Phase | Purpose |
|---|---|---|---|
| `POST /worker-credentials` | owner | P1 | Create; the secret is shown **once**. Body: `{ "name", "scopes": ["jobs:claim","storage:relay"], "expires_at?" }`. |
| `GET /worker-credentials` | owner | P1 | List (id, name, scopes, last used, expiry; never the secret). |
| `DELETE /worker-credentials/:id` | owner | P1 | Revoke. |

Worker-facing routes (`/api/v1/worker/*`) are specified in `worker-protocol.md`. They share the error format and idempotency rules above. Worker credentials cannot call any session route, and sessions cannot call worker routes.

---

## 15. Error code catalogue

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `invalid_json` | Body is not valid JSON. |
| 400 | `validation_failed` | Field-level validation failed; see `details`. |
| 400 | `invalid_cursor` | Cursor malformed or used with different filters. |
| 400 | `invalid_path` | Path rules violated (traversal, NUL, length). |
| 400 | `unsupported_protocol` | Worker protocol header missing or unsupported (worker routes). |
| 401 | `unauthenticated` | No/invalid credentials. |
| 401 | `invalid_credentials` | Wrong username/password (no detail). |
| 401 | `session_expired` | Session past expiry or revoked. |
| 403 | `forbidden` | Authenticated but not allowed (role/scope). |
| 403 | `csrf_failed` | Missing/invalid CSRF token. |
| 403 | `origin_not_allowed` | Origin not in allow-list. |
| 404 | `not_found` | Missing **or** not visible to you. |
| 405 | `method_not_allowed` | |
| 409 | `already_exists` | Name/path taken. |
| 409 | `idempotency_conflict` | Key reused with a different body. |
| 409 | `job_state_conflict` | Transition not allowed from current status. |
| 409 | `upload_incomplete` | Missing parts on `complete`. |
| 409 | `integrity_not_verified` | Object not verified yet. |
| 409 | `job_cancelled` | Job was cancelled; stop and acknowledge (worker routes). |
| 409 | `lease_lost` | Worker lease expired or superseded (worker routes). |
| 410 | `expired` | Export/upload/token expired. |
| 412 | `revision_conflict` | `If-Match` does not match. |
| 413 | `payload_too_large` | Body over limit. |
| 415 | `unsupported_media_type` | |
| 422 | `integrity_mismatch` | Hash or size differs from declared. |
| 422 | `unsafe_archive` | Archive rejected by safety rules. |
| 422 | `weak_password` | |
| 422 | `unsupported_mode` | E.g. import into existing vault. |
| 422 | `verification_failed` | Worker completion did not verify. |
| 428 | `precondition_required` | `If-Match` missing. |
| 429 | `rate_limited` | Throttled; see `Retry-After`. |
| 429 | `daily_budget_exhausted` | Platform budget used; resumes at 00:00 UTC. |
| 500 | `internal_error` | Unexpected; only `request_id` is useful to the caller. |
| 501 | `not_implemented` | Route reserved in this contract. |
| 502 | `storage_provider_error` | Provider returned an error. |
| 503 | `storage_unavailable` | Provider unreachable; retry later. |
| 507 | `storage_quota_exceeded` | Configured storage cap reached. |

---

## 16. Security requirements embedded in the contract

- Authorization checked on every private route; ownership enforced inside every SQL query via bound parameters (no string-built SQL).
- Password hashing: PBKDF2-SHA-256 through WebCrypto (Argon2 and scrypt are not native in Workers). **Constraints found in research:** third-party sources report Workers reject PBKDF2 above **100,000 iterations** ⚠️ (OWASP recommends 600,000 for PBKDF2-SHA256), and a local proxy measurement put 100,000 iterations at about 12.5 ms CPU against the Free plan's 10 ms limit. Whether the real Worker fits is **unknown until spike S1 runs live.** Compensating controls (all required if the cap holds): a server-side **pepper** (a Worker secret mixed in before hashing, so a stolen D1 dump alone cannot be attacked offline), minimum password length 14, throttling and lockout **before** any hashing is attempted, constant-time comparison, and an audit event on every failed login. The stored format is self-describing (`algorithm$iterations$salt$hash`) so parameters can be raised later. If S1 fails at the maximum permitted iterations, the decision is escalated to the owner rather than silently weakened (options are in `architecture-decisions.md`).
- Session tokens: ≥ 256 bits random; only SHA-256 of the token is stored; compare in constant time.
- Request size limits enforced before parsing (`Content-Length` and streaming cut-off).
- Filenames and paths validated per 4.1; `Content-Disposition` built with RFC 5987 encoding; downloads served with `nosniff` and `sandbox` CSP.
- SSRF controls for any server-side URL fetch (6.1).
- Audit logging per section 11; secrets redacted by a central logger, not per call site.
- No public unauthenticated storage endpoint exists. Telegram is reachable only from the Worker.

---

## 17. Compatibility rules between the three repositories

1. **Frontend** talks only to `/api/v1/*` (via the same-origin proxy) and never to Telegram, the worker, or Ignis directly (except the Ignis launch URL).
2. **Worker** talks only to `/api/v1/worker/*` with a worker credential. It sends `X-Worker-Protocol: 1`; the API rejects unsupported versions with `400 unsupported_protocol` (documented in the worker protocol).
3. **API** owns all state transitions. The worker proposes (progress, checkpoints, results); the API validates and decides.
4. Each repository pins the contract version it was built against (`X-API-Version` response header, `contract_version` in `GET /status`).
5. Contract tests: the frontend and worker repos run their HTTP clients against a mock server generated from the OpenAPI file; the API repo runs the same fixtures against the real handlers.

---

## 18. Implemented vs. proposed

This section is a snapshot of the API handler, not a deployment claim. The OpenAPI
`x-implemented` flags are the route-level source of truth.

| Area | State |
|---|---|
| `GET /health`, `GET /api/v1/status` | Implemented in the handler. |
| `POST /auth/login`, `GET /auth/session`, `POST /auth/logout` | Implemented in the handler with cookie sessions, CSRF/origin checks, password pepper and login throttling. |
| `GET/POST /vaults` | Implemented: user-scoped list and create. |
| `GET/POST /vaults/:id/notes`, `GET /notes/:id` | Implemented: basic Markdown note list, create and detail. |
| Note update/delete, folders, trash/restore, revisions and full pagination | Not implemented. |
| Public pages, per-item password protection and public visibility policies | Not implemented. |
| Projects, gallery and public content publishing | Not implemented. |
| File uploads/downloads, Telegram storage and media delivery | Not implemented. |
| Worker credentials and `/api/v1/worker/*` runtime | Not implemented; worker tests remain mock-only. |
| Backup/restore, sync, usage, activity, settings and Ignis integration | Not implemented. |

Implementation markers do not prove production deployment or real-D1 integration. Before
production, run typecheck and focused tests, apply migrations to a disposable D1 database,
exercise owner bootstrap/login/vault/note flows, and verify the deployed Worker configuration.

## Infrastructure inventory

Owner session required. All provider keys stay on the Worker.

- `GET /api/v1/infrastructure/accounts/{id}/inventory` returns the saved snapshot, re-reading the provider if it is five minutes old or more. `?refresh=1` re-reads if it is 30 seconds old or more. `?full=1` also re-reads every per-resource detail and forgets resources that are gone.
- `GET /api/v1/infrastructure/accounts/{id}/metrics?resource={resourceId}` returns that resource with current CPU (cores) and memory (bytes). Render only.

A snapshot is `{state, fetched_at, message, warnings, resources}`. Each resource has `sync`: `current`, `stale` (its listing or the account failed) or `missing` (no longer returned; kept for seven days).

A cron trigger runs every minute and syncs at most one account that is five minutes old or more. Apply migration `0011_infra_snapshots.sql` before deploying.

Limits: 45 provider requests per account per sync. Per-resource details that don't fit are read in later syncs, oldest first. Listings are capped (1000 per Render type, 200 Railway projects per workspace, 1000 Vercel projects per team); a cap is reported in `warnings`.

## Temporary guest passwords

| Method and path | Who | Notes |
| --- | --- | --- |
| `POST /api/v1/auth/guest` | anyone | `{password}`. 10 tries per address and 100 in total per 15 minutes. |
| `GET /api/v1/auth/guest-passes` | owner | Active passes. Never returns passwords or hashes. |
| `POST /api/v1/auth/guest-passes` | owner | `{label, sections, duration_minutes (60 to 43200), current_password, password?}`. A generated password is returned once. |
| `DELETE /api/v1/auth/guest-passes/:id` | owner | Cancels at once. |

A guest session may call only what `GUEST_ALLOWED` in `src/guest.ts` lists. Everything else is `403 guest_forbidden`. A new route is closed to guests until it is added there.
Changing, recovering or resetting the owner password cancels every pass.
For a guest, a PIN-locked note carries `locked: true` and no text, marks or PIN hash.
