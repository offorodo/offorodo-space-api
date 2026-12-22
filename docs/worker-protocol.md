# Worker Protocol — API ↔ Temporary Python Worker

| | |
|---|---|
| **Status** | **Proposed design.** Not implemented, not tested. |
| **Protocol version** | `1` (header `X-Worker-Protocol: 1`) |
| **Date** | 2026-12-21 (revision 2, same day) |
| **Revision 2 changes** | Codespaces started manually is the primary host; Actions optional. Backup procedure now captures inline note content (revision 1 omitted it: a defect). Added the reserved `replicate` job type. Notes on Telegram's deletion limit. No wire-format changes, so protocol version stays `1`. |
| **Companion docs** | `api-contract.md` (shared conventions, error format, job resource), `research-and-platform-limits.md` (limits and spikes) |
| **Repos** | API: `offorodo-space-api`. Worker: `offorodo-space-worker` (not inspected). |

The worker is a **short-lived, host-agnostic process** (GitHub Codespaces, GitHub Actions or a local machine). It is not a service and holds no authority of its own. The API owns job state and decides every transition; the worker proposes progress and results.

---

## 1. Design principles

1. **Pull, not push.** The API cannot call into a Codespace. The worker polls for work.
2. **Lease + fencing.** A claimed job is leased for a short time. Every claim issues a fresh `lease_token`. A stale token can never write (`409 lease_lost`).
3. **Resumable by construction.** Work is split into batches; after each batch the worker saves a checkpoint. A replacement worker resumes from the last checkpoint.
4. **Idempotent batches.** Re-sending any batch (same job, same `batch_id`) is safe.
5. **Verify before success.** A job reaches `succeeded` only after the API verifies the result (section 9). The worker saying "done" is not enough.
6. **Budget-aware.** Free-tier D1 and request budgets are small. The worker asks for its remaining budget and pauses instead of failing (section 11).
7. **Least privilege.** Worker credentials can claim jobs and relay storage. They cannot read user sessions, change passwords, create credentials, or call user routes.
8. **No always-on assumptions.** Any worker may disappear at any time (idle timeout, quota end, crash). Nothing is lost except in-flight work.

---

## 2. Roles and trust

| Party | Trusted for | Not trusted for |
|---|---|---|
| API | Authorization, state transitions, verification, secrets (Telegram token) | — |
| Worker | CPU/disk work: extract, hash, zip | Deciding success, choosing destinations, identity of the user, anything it reports without re-validation |
| Browser | Initiating jobs as the logged-in user | Job state, worker data |

All data returned by a worker (paths, sizes, hashes, counts) is validated again by the API: path rules (`api-contract.md` 4.1), size caps, hash format, counts against the manifest.

---

## 3. Worker authentication

### 3.1 Credentials

- Created by the owner via `POST /api/v1/worker-credentials` (shown once). Format `wk_<id>.<secret>`; the API stores only a hash of the secret.
- Scopes: `jobs:claim`, `storage:relay`, `jobs:report`. Default for a new credential: all three. Optional `expires_at`.
- Sent as `Authorization: Bearer wk_…` on every `/api/v1/worker/*` request, over HTTPS only.
- Revocation takes effect on the next request. Rotation: create the new credential, restart the worker with it, revoke the old one.
- Secrets live in the host's secret store (Codespaces secrets / Actions secrets), never in the repository, never in logs. The worker redacts `Authorization` and any value matching `wk_…` from logs.

### 3.2 Request identity

Every worker request includes headers:

| Header | Meaning |
|---|---|
| `X-Worker-Protocol` | `1` |
| `X-Worker-Id` | Self-chosen id for this process instance (UUID generated at start). Informational + used to detect a second worker contending for a lease. |
| `X-Worker-Runtime` | `codespaces | actions | local | other` (informational) |
| `Idempotency-Key` | Required on POST routes that mutate (batches use `batch_id` instead). |

Unsupported protocol version → `400 unsupported_protocol` with `details.supported: [1]`.

### 3.3 Why not give the worker the Telegram bot token

Proposed decision D4: the worker relays all provider traffic through the API (section 7). This keeps the single copy of the token in the API, lets the API count every storage operation, and means a leaked worker credential can be revoked without rotating the bot token. Cost: every part transfer is an API request (counted against 100,000/day) and an extra hop. If measurements (spike S10) show this is too expensive, a later protocol version may add an opt-in `direct_provider` mode; it is **not** part of protocol 1.

---

## 4. Job model (worker view)

The resource shape is the one in `api-contract.md` section 10. Worker-relevant fields:

| Field | Notes |
|---|---|
| `type` | `vault_import | vault_export | bulk_upload | bulk_download | backup | restore | index | verify_integrity | bulk_migration | bookmark_metadata | replicate` (`replicate` is reserved until a second provider is approved) |
| `params` | Type-specific, validated by the API at creation. Contains **no secrets**. |
| `attempt` | Increments on each claim. |
| `max_attempts` | Default 5. |
| `checkpoint` | JSON ≤ 64 KiB, opaque to the API except `seq`. |
| `checkpoint_seq` | Monotonic; the API rejects a checkpoint with a lower `seq`. |
| `run_after` | Earliest time the job may be claimed (retry backoff, pause). |
| `cancel_requested` | Set by the user. |

### 4.1 State machine

```
                 create (export/backup/...)             create (import)
                        │                                    │
                        ▼                                    ▼
                    ┌────────┐   start (archive uploaded) ┌────────────────┐
                    │ queued │◄────────────────────────── │ awaiting_input │
                    └───┬────┘                            └────────┬───────┘
          claim         │  ▲  lease expired / release /            │ cancel
                        ▼  │  retryable fail (attempts left)       ▼
                    ┌────────┐───────────────────────────────►┌───────────┐
                    │running │                                 │ cancelled │
                    └─┬─┬─┬──┘                                 └───────────┘
        budget empty  │ │ │ user cancel                              ▲
                      │ │ └──────────► ┌────────────┐  worker ack    │
                      │ │              │ cancelling │────────────────┘
                      ▼ │              └────────────┘
                 ┌────────┐  budget resets (00:00 UTC) → queued
                 │ paused │
                 └────────┘
                      running ──complete + verified──► succeeded
                      running ──non-retryable / attempts exhausted──► failed
                      failed ──user retry──► queued
```

Rules:
- Only the API changes status. Worker calls cause transitions; they do not set them.
- `succeeded`, `failed`, `cancelled` are terminal (except user `retry` for `failed`).
- A `cancelling` job whose lease expires moves straight to `cancelled` (nobody is left to acknowledge).

---

## 5. Claiming and leases

### 5.1 `POST /api/v1/worker/claim`

Request:

```json
{ "worker_id": "6f1c…", "capabilities": ["vault_import", "vault_export", "backup", "restore", "verify_integrity"],
  "runtime": { "kind": "codespaces", "max_runtime_s": 14400, "free_disk_mb": 20000 } }
```

`200` (job claimed):

```json
{ "data": {
    "job": { "id": "job_01J…", "type": "vault_import", "params": { "vault_id": "vlt_01J…", "archive_object_id": "obj_01J…",
             "options": { "include_hidden": true, "include_git": false, "symlinks": "skip" } },
             "attempt": 2, "max_attempts": 5, "checkpoint": { "seq": 17, "data": { "next_entry": 4200 } },
             "progress": { "total_items": 10432, "completed_items": 4200, "failed_items": 1 } },
    "lease": { "token": "ls_9c3a…", "expires_at": "2026-12-21T10:01:30.000Z", "ttl_s": 90, "heartbeat_every_s": 30 },
    "limits": { "part_size": 16777216, "max_batch_items": 200, "max_checkpoint_bytes": 65536 } } }
```

`204 No Content` with `Retry-After: <seconds>` when no eligible job exists. The API returns a hint that grows when idle (15 s → 60 s) to protect the request budget.

Claim rules:
- Eligible: `status = queued`, `run_after <= now`, type ∈ `capabilities`, oldest first.
- Atomic: one D1 statement updates `status`, `lease_token`, `lease_expires_at`, `attempt = attempt + 1`, `worker_id` where the row is still `queued`. If two workers race, only one row update succeeds.
- A worker may hold **at most one** lease per credential in protocol 1.

### 5.2 Heartbeat (renews lease, reports progress, saves checkpoint)

`POST /api/v1/worker/jobs/:id/heartbeat`

```json
{ "lease_token": "ls_9c3a…",
  "progress": { "phase": "uploading", "total_items": 10432, "completed_items": 4310, "failed_items": 1,
                "bytes_total": 734003200, "bytes_done": 311000000, "message": "Uploading attachments" },
  "checkpoint": { "seq": 18, "data": { "next_entry": 4310 } } }
```

`checkpoint` is optional on a heartbeat; progress is always accepted. `200`:

```json
{ "data": { "lease": { "expires_at": "2026-12-21T10:02:00.000Z" },
            "cancel_requested": false, "pause": null, "budget": { "d1_rows_written_remaining": 61234 } } }
```

- Lease TTL **90 s**, heartbeat **every 30 s**. One missed heartbeat is tolerated; three consecutive losses expire the lease.
- Stale token → `409 lease_lost`. The worker must stop writing immediately and exit the job (it may re-enter claim).
- Heartbeat writes **one job row** (progress + lease + checkpoint). That is the whole per-heartbeat D1 cost.
- `pause: { "reason": "daily_budget", "until": "…" }` tells the worker to checkpoint, call `release`, and sleep (section 11).

### 5.3 Lease expiry reaper

A Cron Trigger (every 5 minutes) runs one small paged statement:

- `running` jobs with `lease_expires_at < now`:
  - attempts left → `queued` with `run_after = now + backoff(attempt)`, checkpoint preserved, `retry_count + 1`.
  - attempts exhausted → `failed` with `error.code = "lease_expired"`.
- `cancelling` jobs with expired lease → `cancelled`.

The reaper must stay under the 10 ms CPU limit: it processes at most N jobs per run (N ≈ 20) and exits.

### 5.4 Voluntary release

`POST /api/v1/worker/jobs/:id/release` `{ "lease_token", "reason": "shutting_down|budget_pause|host_idle", "checkpoint": {…} }` → job back to `queued` (`run_after` set for budget pauses), **attempt not penalised** (the API decrements the counter for voluntary releases). Workers should call this on SIGTERM and before sleeping.

---

## 6. Checkpoints and resumability

- A checkpoint is the smallest JSON that lets a fresh worker continue without repeating committed work. ≤ 64 KiB; larger → `413 payload_too_large`.
- Save a checkpoint after **every committed batch** (not every item).
- `seq` increases by 1 per checkpoint; the API stores the highest and ignores lower.
- On resume the worker must **re-verify the checkpoint's assumptions** (for example, re-download the archive object and confirm its SHA-256 before trusting `next_entry`) and treat repeated batches as normal.
- All mutating batch endpoints are keyed by `batch_id` (UUID chosen by the worker). The API stores the last N results for a job and replays the same response on repeat.

Checkpoint contents per type (informational; the API treats them as opaque but validates size):

| Type | Checkpoint data |
|---|---|
| `vault_import` | `stage`, `archive_sha256`, `next_entry_index`, `manifest_batches_done`, `commit_batches_done`, counters |
| `vault_export` | `stage`, `next_manifest_cursor`, `zip_part_index`, `zip_bytes_written` |
| `backup` | `stage`, `table_cursors`, `manifest_part_index` |
| `restore` | `stage`, `manifest_object_id`, `apply_cursor` |
| `verify_integrity` | `next_object_cursor`, counters |

A job that cannot resume safely must fail with `error.code = "checkpoint_unusable"` rather than guess.

---

## 7. Storage relay (worker ↔ API ↔ Telegram)

All routes require `storage:relay`. The worker never receives Telegram identifiers or tokens.

| Method & path | Purpose |
|---|---|
| `POST /api/v1/worker/storage/objects` | Declare an object `{job_id, sha256, size, mime_type?, purpose}`. Returns `{object_id, parts_total, part_size, dedupe}`. `dedupe: true` means a verified object with this hash already exists; no upload needed. |
| `PUT /api/v1/worker/storage/objects/:id/parts/:n` | Upload part `n` (binary; headers `X-Part-SHA256`, `X-Lease-Token`). ≤ 16 MiB. |
| `POST /api/v1/worker/storage/objects/:id/finalize` | Close the object; API assembles the chunk map and runs size verification. Returns `integrity: uploaded|size_checked`. |
| `POST /api/v1/worker/storage/objects/:id/verify` | Request hash-level verification (see below). |
| `GET /api/v1/worker/storage/objects/:id/parts/:n` | Download part `n` (binary). |
| `GET /api/v1/worker/storage/objects/:id` | State: `{size, sha256, parts_total, integrity}`. |

Integrity levels (also used in the user API):

| Level | How | Who computes |
|---|---|---|
| `uploaded` | Provider accepted every part. | API |
| `size_checked` | Provider-reported size equals declared size for each part. | API |
| `hash_verified` | Parts re-downloaded and their SHA-256 matched the declared hashes, and the combined hash matched the declared object hash. | **The worker** downloads parts through `GET …/parts/:n` and reports `{part_sha256[]}`; the API compares to declared values and, if equal, records `hash_verified`. |

Rules:
- A file or version becomes visible to users as `verified` only at `hash_verified` for worker-written objects. The API alone never trusts the worker's *claim*: it compares hashes the worker reports with the hashes the worker declared **and** with the Telegram-reported part sizes; for interactive user uploads where no worker exists, level `size_checked` is the minimum and a background `verify_integrity` job raises it to `hash_verified`.
- The API may sample-verify: for any object the worker marked verified, the API can re-hash a random part itself during a later request when budget allows (spike S6 decides feasibility).
- Rate pacing: the API serializes Telegram uploads to ≤ 1 message/second per channel and honours `retry_after` on 429 (research doc T6). Workers must expect `429 rate_limited` with `Retry-After` and obey it.
- Provider errors: `502 storage_provider_error` (retryable), `503 storage_unavailable` (retryable), `507 storage_quota_exceeded` (not retryable).
- **No deletion through the relay in protocol 1.** Mirrors of the Bot API docs report a 48-hour limit on `deleteMessage` (unconfirmed), so old Telegram chunks cannot be reliably removed anyway; abandoned uploads simply stay unreferenced.

---

## 8. Job-type procedures

Common to all: claim → loop {work a batch → heartbeat/checkpoint} → `complete` → API verifies → terminal state.

### 8.1 `vault_import` (new vault only)

Preconditions: archive uploaded as an object (`purpose: import_archive`) and verified; target vault exists, empty, flagged `import_in_progress`. **No existing vault is ever the target.**

**Stage A — fetch.** Download the archive parts to local disk; recompute SHA-256; must equal `params.archive_sha256` or fail `integrity_mismatch`.

**Stage B — safe scan (before extracting anything).** Read the ZIP central directory only. Reject the **whole job** (`unsafe_archive`) if any rule is violated; otherwise build an in-memory entry list.

| Rule | Behaviour |
|---|---|
| Absolute path, drive letter, UNC, leading `/`, `\` separators | Reject archive. |
| `..` segment anywhere, NUL, control characters | Reject archive. |
| Path > 1,024 bytes or segment > 255 bytes | Reject entry as `invalid_path` (listed in report; job continues). |
| Symlink / hardlink / device entries | Skip entry, report `symlink`. Never created on disk, never followed. |
| Encrypted entries | Skip, report `encrypted`. |
| Duplicate paths in archive | Last wins; report `duplicate_path_in_archive`. |
| Case or Unicode-normalization collisions | Keep both; flag `case_collision` / `normalization_collision` (never rename). |
| Zip-bomb limits | Max entries 200,000; max total uncompressed 20 GiB (configurable); per-entry compression ratio > 1000:1 → reject archive; nesting of archives is **not** expanded. |
| Hidden files, `.obsidian/**` | Included. |
| `.git/**` | Excluded unless `include_git: true`; reported as `excluded_git`. |

Extraction writes only under a per-job temp directory using a path-join that re-checks the resolved path starts with the temp root (defence in depth).

**Stage C — manifest.** For each entry compute SHA-256 and size. Send in batches (≤ 200) to `POST /api/v1/worker/jobs/:id/import/manifest` with a `batch_id`. The API normalizes/validates paths again and answers per entry: `inline` (Markdown ≤ 512 KiB and valid UTF-8 → content will be sent in commit), `need_upload`, or `exists` (hash already stored).

**Stage D — upload.** For `need_upload` entries: declare object, upload parts, finalize, verify (section 7). Small files (< 16 MiB) are a single part.

**Stage E — commit.** `POST …/import/commit` with batches (≤ 100 entries): `{path, kind, size, sha256, mime_type, object_id | inline_content}`. The API creates folder/file/version rows in one D1 batch, increments the vault `change_seq`, and refuses entries whose object is not verified. Inline content is validated: UTF-8 decodes without loss and its SHA-256 equals the manifest hash; otherwise the entry is treated as binary (stored as an object). Markdown bytes are never changed.

**Stage F — complete.** Worker sends totals; API verification in section 9.

### 8.2 `vault_export`

1. `GET /api/v1/worker/jobs/:id/export/manifest?cursor=` → pages of `{path, kind, size, sha256, storage: inline|object, object_id?, inline_content?}` (soft-deleted entries excluded unless requested).
2. Worker rebuilds the folder tree on disk (same path-safety checks, since paths came from the API and are re-validated), downloading object parts via the relay and writing inline content verbatim.
3. Worker re-hashes every written file against the manifest.
4. Worker creates the ZIP (stored/deflate; fixed timestamps from `updated_at`), adds `MANIFEST.sha256`.
5. Worker verifies the ZIP: re-open, read every entry, compare hashes to the manifest.
6. Worker uploads the ZIP as an object (`purpose: export_archive`), verifies it, calls `complete` with `{archive_object_id, size, sha256, entries}`.
7. The API verifies counts and marks the export downloadable for 7 days.

### 8.3 `backup`

1. Worker pages D1 tables through `GET /api/v1/worker/jobs/:id/backup/export?table=<name>&cursor=` (allow-listed tables; secret columns such as password hashes, session hashes and credential hashes are **excluded by the API**, not by the worker). The allow-list **includes inline note bodies and inline version bodies**; those pages are limited by bytes (≤ 4 MiB per response), not just row count, and they count against the daily rows-read budget.
2. Worker writes `manifest.json` (schema version, table row counts, per-table SHA-256, vault trees, file/version/object/chunk references with checksums) plus `manifest.sha256`.
3. Worker uploads the manifest as an object (`purpose: backup_manifest`), verifies it, then calls `complete`.
4. API records the backup row. If spike S3 confirms the pin/anchor mechanism, the API pins the manifest message in the channel (recovery anchor).
5. The owner is prompted to download the manifest (`GET /api/v1/backups/:id/manifest`) and keep an off-site copy. `anchor.off_site_downloaded_at` records that they did.

A backup contains everything that lives only in D1 (including inline notes and their versions) and **references** provider-held bytes (Telegram chunks) without copying them. Recovery of attachments and large files therefore still requires the provider copies to exist. Because Telegram may delete files at any time (Bot Developer Terms 6.3), the owner-downloadable export archive (`vault_export` with bytes) is the recommended off-site copy, and a second provider is a design requirement. Each backup summary states `includes.inline_content: true` and `includes.provider_bytes: false`.

### 8.4 `restore`

Modes: `dry_run` and `into_new_vaults` (`api-contract.md` section 9). Never overwrites existing data.

1. Download the manifest object; verify its hash against `backups.manifest.sha256`.
2. **Dry run:** for each referenced object, ask the API to `stat`/`verify` through the relay; report missing or mismatched objects; stop.
3. **Apply:** create new vaults with new ids, re-create folders, files, versions pointing at the **existing verified objects**; apply in batches with checkpoints.
4. Complete with verification (section 9).

### 8.5 `verify_integrity`

Iterate objects by cursor; for each, download parts, hash, report `{object_id, ok}`; failures recorded on the object and raised as job `result.failures`. Never deletes or "repairs" anything automatically.

### 8.6 `bulk_download`, `bulk_upload`, `index`, `bookmark_metadata`, `bulk_migration`

Follow the same claim/heartbeat/checkpoint/complete skeleton. `bulk_migration` is **plan-then-approve**: the first run produces a dry-run plan stored as the job result; execution requires a separate user-approved job. `bookmark_metadata` must apply the SSRF rules in `api-contract.md` 6.1 and may only call URLs the API supplies.

---

## 9. Completion and verification

`POST /api/v1/worker/jobs/:id/complete`

```json
{ "lease_token": "ls_9c3a…",
  "result": { "totals": { "entries": 10432, "files": 10211, "folders": 221, "bytes": 734003200 },
              "skipped": 15, "warnings": 3, "manifest_sha256": "…" } }
```

The API **recomputes** from its own state and compares:

| Type | Checks (all must pass) |
|---|---|
| `vault_import` | Count of non-deleted entries in the target vault equals `files + folders` minus skipped entries from the manifest; every file's object (if any) is `hash_verified`; sum of sizes equals reported bytes; the stored manifest hash (accumulated across batches) equals `manifest_sha256`; no entry is left in `pending`. |
| `vault_export` | Archive object `hash_verified`; entry count equals manifest count; `MANIFEST.sha256` entry present in the worker-reported list. |
| `backup` | Manifest object `hash_verified`; per-table counts equal live counts at backup time (taken from the job's snapshot counters); manifest hash recorded. |
| `restore` | New vault entry counts equal manifest counts; every referenced object is retrievable (`size_checked` or better). |
| `verify_integrity` | All objects in scope visited exactly once (cursor exhausted). |

Outcomes:
- All pass → `succeeded`, vault flag `import_in_progress` cleared.
- Any fail → `422 verification_failed` with a list; the job stays `running` for the worker to fix (up to 2 re-complete attempts), otherwise `failed` with `error.code = "verification_failed"`. The target vault is left flagged `import_incomplete`; nothing is deleted.

`POST /api/v1/worker/jobs/:id/fail`:

```json
{ "lease_token": "ls_9c3a…", "error": { "code": "storage_provider_error", "message": "429 from provider", "retryable": true },
  "checkpoint": { "seq": 21, "data": { … } } }
```

- Retryable and attempts left → `queued` with backoff `min(30 s · 2^attempt, 1 h)` plus jitter.
- Non-retryable (`unsafe_archive`, `integrity_mismatch` on the archive, `invalid_params`, `checkpoint_unusable`) → `failed` immediately.

---

## 10. Cancellation

1. User calls `POST /api/v1/jobs/:id/cancel`.
2. `queued`/`awaiting_input` → `cancelled` immediately. `running` → `cancelling`, `cancel_requested = true`.
3. The worker sees `cancel_requested: true` in the next heartbeat response (≤ 30 s). It stops starting new batches, finishes or abandons the in-flight batch (never half-commits: commits are atomic per batch), saves a checkpoint, and calls `POST /api/v1/worker/jobs/:id/cancel-ack`.
4. API sets `cancelled`. An import's target vault keeps what was committed and is flagged `import_incomplete`; the user may delete that new vault later. Nothing else is touched.
5. Uploaded-but-unreferenced objects stay (no deletion in Phase 1).

---

## 11. Budget awareness and pausing

`GET /api/v1/worker/budget` → remaining estimated platform budget for the day:

```json
{ "data": { "resets_at": "2026-12-22T00:00:00.000Z",
            "d1_rows_written_remaining": { "value": 61234, "source": "measured_minus_documented_limit" },
            "requests_remaining": { "value": 71000, "source": "measured_minus_documented_limit" },
            "recommended_batch_items": 100, "min_interval_ms": 1000 } }
```

- The worker reads this at claim and every ~5 minutes (it is also embedded in heartbeat responses).
- The API reserves **20 %** of each daily budget for interactive use; background jobs may consume only the remainder. When the remainder is exhausted the API returns `pause: {reason: "daily_budget"}`; the worker checkpoints and `release`s. The job shows `paused` until 00:00 UTC, then returns to `queued`.
- Batches adapt: `recommended_batch_items` shrinks as the budget does.
- Requests per worker run (rule of thumb): ~1 heartbeat per 30 s + ~1 request per part + ~1 request per 100 manifest/commit entries. A 4-hour run with 10,000 small uploads is on the order of 10,000–12,000 requests (≈ 10 % of the daily request budget). Spike S2/S10 replace this guess.

---

## 12. Operator runbook: disaster recovery (outside the API)

For loss of the D1 database while the Telegram channel still exists. **Proposed; each step depends on spike S3.**

1. Create a new D1 database (owner action; no automated production changes).
2. Apply migrations to the schema version recorded in the latest manifest.
3. Obtain the latest manifest: (a) the copy the owner downloaded, or (b) the pinned message in the channel, if the anchor mechanism is verified.
4. Run the restore tool in dry-run mode against the manifest (a restore routine that can run before the API has any data; to be specified when implemented).
5. Apply into new vaults; compare counts and sample hashes.
6. Only then point the frontend at the restored API.

Time Travel (7 days on Free) is the faster path for D1 mistakes within a week and should be tried first.

---

## 13. Worker host lifecycle

| Host | Notes |
|---|---|
| **Codespaces (primary, owner-approved)** | **Started manually** by the owner for heavy jobs; the API never starts it. Free plan: 120 core-hours/month; idle timeout default 30 minutes; blocked when quota is exhausted with no payment method. The worker must treat shutdown as normal (SIGTERM → release). Keep-alive by activity is **not** relied on. The UI shows queued jobs with `worker.last_seen_at` and a "start the worker" hint when no worker has checked in recently. |
| GitHub Actions (optional, later) | Ephemeral job via `workflow_dispatch`. Would need a token the owner supplies; **not** part of the baseline. The protocol is identical, so adding it later changes nothing here. |
| Local | Owner runs the script on demand. |

Worker startup sequence: read config from environment (`API_BASE_URL`, `WORKER_CREDENTIAL`) → `GET /api/v1/worker/ping` (checks credential + protocol + clock skew ≤ 60 s) → claim loop with idle backoff (15 s → 60 s) → exit after **N minutes idle** (default 10) to save quota.

Local disk: the worker checks free disk before claiming; a job needing more than available space is released with `reason: "insufficient_disk"`, and the API marks it `needs_attention` in its error field rather than retrying forever.

---

## 14. Error codes specific to worker routes

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `unsupported_protocol` | Header missing or version unsupported. |
| 401 | `unauthenticated` | Bad credential. |
| 403 | `forbidden` | Credential lacks scope. |
| 404 | `not_found` | Job/object not visible to this credential. |
| 409 | `lease_lost` | Lease token stale; stop work on this job. |
| 409 | `job_state_conflict` | Operation invalid for current status. |
| 410 | `expired` | Lease or object expired. |
| 413 | `payload_too_large` | Batch/checkpoint over limit. |
| 422 | `unsafe_archive` / `integrity_mismatch` / `verification_failed` | As in `api-contract.md`. |
| 429 | `rate_limited` / `daily_budget_exhausted` | Obey `Retry-After`. |
| 502/503/507 | `storage_provider_error` / `storage_unavailable` / `storage_quota_exceeded` | As in `api-contract.md`. |

---

## 15. Security checklist

- Worker credentials hashed at rest, scoped, revocable, optionally expiring; secrets never logged.
- Fencing tokens prevent two workers from writing the same job.
- Every worker-supplied value re-validated; the worker cannot name arbitrary vaults (only the job's `vault_id`), cannot create jobs, cannot read other jobs.
- Archive handling rules (8.1 Stage B) are mandatory and tested with hostile fixtures: traversal, absolute paths, symlink escapes, zip bombs, deep nesting, Unicode tricks, huge entry counts.
- Worker temp files live in a per-job directory removed on exit; secrets are never written to disk.
- No payload from a job result is rendered as HTML anywhere without escaping.
- API never returns Telegram identifiers or URLs to the worker.

---

## 16. Test plan (to implement with the protocol)

| Area | Tests |
|---|---|
| Auth | Missing/wrong/revoked/expired credential; scope enforcement; protocol header handling. |
| Claim | Race between two workers (exactly one wins); type filtering; `run_after`; idle backoff hints. |
| Lease | Heartbeat extends; missing heartbeats expire; stale token rejected; reaper requeues; attempts exhausted → failed. |
| Checkpoint | Monotonic `seq`; size cap; resume reproduces the same final state after a crash at every stage boundary (fault injection). |
| Idempotency | Replayed `batch_id` returns the original response; no double writes. |
| Cancellation | Queued, running and mid-batch cancel; ack path; lease-expiry-while-cancelling. |
| Import/export | Hostile archive corpus; round-trip: import → export → byte-compare every file; duplicate detection; case collisions; hidden files and `.obsidian` preserved; Markdown byte-exact. |
| Verification | Tampered object detected; count mismatch fails the job; no `succeeded` without verification. |
| Budget | Pause on exhausted budget; resume after reset (clock injected). |
| Storage relay | Mock Telegram: 429 with `retry_after`, partial failure, oversize part, size mismatch. **Mocks do not prove live Telegram behaviour**; live tests are the spikes. |
| Contract | Mock server and mock worker generated from the same fixtures. |

---

## 17. Not covered by protocol 1 (deliberately)

- Direct worker↔Telegram transfer; multiple concurrent jobs per worker; streaming progress channels (SSE/WebSockets); worker auto-update; remote command execution of any kind. The worker only performs the job types listed here.