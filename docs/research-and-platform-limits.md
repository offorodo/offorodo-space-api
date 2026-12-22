# Research and Platform Limits

| | |
|---|---|
| **Status** | Research document (revision 2). Nothing here describes implemented code. |
| **Research date** | 2026-12-21 (rev. 1 and rev. 2 same day) |
| **Revision 2 adds** | Telegram and Obsidian terms read in full; local spike results (section 8.1); corrected PBKDF2 and backup findings. See `architecture-decisions.md`. |
| **Repository inspected?** | **No.** `offorodo-space-api` is private and was not accessible. No file, test, CI run or migration was inspected, run or committed. |
| **Scope** | Telegram as file storage, Cloudflare Workers/D1 free-tier limits, Ignis hosting feasibility, free hosting alternatives. |

## 0. How to read this document

Every fact carries a confidence marker:

| Marker | Meaning |
|---|---|
| ✅ | Read in an official vendor document during this research session. |
| ⚠️ | From a third-party page, community post, vendor-comparison blog, or an older mirror of official docs. Treat as a lead, not a fact. |
| ❓ | Not verified. Comes from general knowledge or was not found. Needs a spike (section 8) before the design depends on it. |

Limits change. Re-check section 9 sources before each implementation phase. Nothing in this document is a measurement of this project's own usage.

---

## 1. Telegram Bot API as file storage

### 1.1 Documented limits

| Topic | Finding | Marker | Source |
|---|---|---|---|
| Download size via `getFile` | Bots can only download files up to **20 MB**. | ✅ | [Bots FAQ](https://core.telegram.org/bots/faq) |
| Upload size (hosted Bot API) | Bots can send files of any type up to **50 MB**; Telegram says this "may be changed in the future". | ✅ | [Bots FAQ](https://core.telegram.org/bots/faq) |
| `file_id` persistence | "Yes, file_ids can be treated as persistent." | ✅ | [Bots FAQ](https://core.telegram.org/bots/faq) |
| Send rate, one chat | Avoid more than **1 message/second** in a single chat; short bursts are tolerated, then HTTP 429. | ✅ | [Bots FAQ](https://core.telegram.org/bots/faq) |
| Send rate, group | Max **20 messages/minute** in a group. | ✅ | [Bots FAQ](https://core.telegram.org/bots/faq) |
| Send rate, bulk | About **30 messages/second** across different users without paid broadcasts. | ✅ | [Bots FAQ](https://core.telegram.org/bots/faq) |
| Channel-specific send rate | Not stated in the FAQ. Assume the single-chat rule (1/s) until measured. | ❓ | — |
| Caption length | `sendDocument` captions: 0–1024 characters. | ✅ | [sendDocument](https://core.telegram.org/bots/api/methods/senddocument.md) |
| Re-sending by `file_id` | Reported up to 2 GB. Not needed by this design. | ⚠️ | dev.to article on `sendDocument` |
| `getFile` link lifetime | Guaranteed valid at least 1 hour; call `getFile` again after. | ⚠️ | Older mirror of Bot API docs |
| Local Bot API server | Running your own server in `--local` mode allows **uploads up to 2000 MB** and **downloads without a size limit**. Requires hosting a process and an `api_id`/`api_hash`. | ⚠️ | READMEs of `tdlib/telegram-bot-api` forks; official anchor referenced: `core.telegram.org/bots/api#using-a-local-bot-api-server` (not read) |
| Bots reading channel history | A bot cannot list old channel messages; it only receives new `channel_post` updates. Therefore references (`chat_id`, `message_id`, `file_id`, `file_unique_id`) must be recorded **at upload time**. | ❓ | General knowledge, needs spike S3 |
| Durability / SLA | No documented durability or availability guarantee for bot-uploaded files was found. | ❓ | — |
| Terms of service for use as bulk storage | **Read in full (rev. 2).** See section 1.4: the Bot Developer Terms name "cloud storage sites" as a prohibited use and allow Telegram to delete files at any time. | ✅ | [Bot Developer Terms](https://telegram.org/tos/bot-developers) |
| `deleteMessage` | Third-party mirrors of the Bot API reference state a message can only be deleted if sent less than 48 hours ago. If true, **old chunks can never be garbage-collected through the API**. Not confirmed on the official reference in this session. | ⚠️ | Mirrors of Bot API docs |
| `retry_after` on HTTP 429 | Bot API error responses carry `parameters.retry_after` (seconds). | ⚠️ | Mirrors of Bot API docs; live confirmation in S3 |
| `getChat` returns the pinned message | Chat objects include `pinned_message` (a full message, so a pinned document carries its `file_id`). This is what the "recovery anchor" relies on. | ⚠️ | Mirrors of Bot API docs; live confirmation in S3 |

### 1.2 Can Telegram be the primary file store?

**Technically workable at this project's scale. Policy and durability risk is high. It must never be the only copy of anything irreplaceable, and (revision 2) the terms make it unsuitable as the unquestioned primary store. See section 1.4.**

Why it is workable:
- A personal vault is mostly Markdown (small) plus attachments (mostly images/PDFs under 20 MB).
- The 20 MB download ceiling can be respected by **chunking at 16 MiB**, which also leaves margin for MB-vs-MiB ambiguity in the docs. One open-source Telegram storage adapter makes the same choice (20 MB chunks, 50 MB upload limit) ⚠️.
- `file_id`s are documented as persistent.

Why it is risky:
1. **Single point of failure.** One bot + one channel + one Telegram account. Loss, restriction or ban removes all bytes. No SLA found ❓.
2. **No listing.** The channel cannot be enumerated by the bot (❓), so D1 is the only index. Losing D1 without an exported manifest means losing the map to the bytes. See "recovery anchor" in section 6.
3. **Throughput.** About 1 message/second means ~3,600 uploads/hour per channel if every file were its own message. A 10,000-file vault would take ≥ 2.8 hours. Mitigations: keep small Markdown inline in D1; deduplicate by SHA-256; optionally pack small attachments into shared blobs (decision D6 below).
4. **Policy risk.** Now read: see section 1.4. This risk is serious, not hypothetical.
5. **Download path.** Every read of a Telegram-backed file costs 2 subrequests (`getFile` + file fetch) per chunk. The free Worker plan allows 50 subrequests per request ✅, so one request can serve roughly 20 chunks (~320 MiB) at most, fewer once D1 queries are counted. Large downloads must be paged by range.

### 1.3 Design consequences (proposed)

| ID | Consequence |
|---|---|
| T1 | Chunk size **16 MiB**, hard maximum 19 MiB. |
| T2 | Treat an object as `stored` only after a verification step (size check at minimum, SHA-256 re-download check for the "verified" level). |
| T3 | Record at upload time: `chat_id` (server-side only), `message_id`, `file_id`, `file_unique_id`, `size`, per-chunk SHA-256. Never expose to browsers. |
| T4 | Put a self-describing JSON caption (≤ 1,024 chars) on every chunk: object SHA-256, chunk index/total, schema version. This helps manual recovery. |
| T5 | Keep at least one **second copy of the backup manifest** outside Telegram (see section 6). |
| T6 | Honour HTTP 429 `retry_after` ❓ (standard Bot API behaviour; confirm in spike S3). Never retry blindly. |
| T7 | Provider interface must not assume object-store semantics (no listing, no atomic rename, delete may be restricted). |

### 1.4 Terms of service findings (read 2026-12-21)

Source: Telegram Bot Platform Developer Terms of Service, https://telegram.org/tos/bot-developers (the site served a stored copy dated 2026-10-27). Not legal advice; this is a plain reading of the text.

| Clause | What it says (paraphrased) | Why it matters here |
|---|---|---|
| **5.2(e)** | A bot must not be used together with external frontends, frameworks or tools to build external services that diverge significantly from the platform's intended use cases. The example given is **cloud storage sites**. | Offorodo Space is a web app (frontend) backed by a bot that stores files. That is close to the named example. Telegram decides compliance "in its sole discretion". |
| **6.3** | Telegram may delete or make inaccessible whole chats, messages, media and files at any time, gives no guarantee that data stays available or uncorrupted, and expects developers to design persistence so that losing that data has no effect. | Telegram itself says not to rely on it for durability. |
| **10** | Violations can lead to termination of the bot, a ban of the Telegram **account** tied to it, and bans of affiliated **channels**. No compensation. | The owner's Telegram account and the storage channel are both at risk. |
| **5.2(f)** | A bot must not try to circumvent rate limits. | Pacing and honouring `retry_after` are mandatory, not optional. |
| **12.3 / 13** | Service provided "as is"; Telegram may change or discontinue the platform at any time without notice. | Limits (20 MB / 50 MB) can change. |
| **4.3** | Collecting data beyond what the service needs is prohibited. | Not an issue for owner-only storage of the owner's own files. |

The general Telegram Terms of Service (https://telegram.org/tos) were read earlier in this session and no storage-specific clause was noted; that read was not repeated for this revision.

Consequences adopted in `architecture-decisions.md`:
1. Telegram is a **best-effort byte store**, not the durability layer. Durability comes from owner-downloaded backups and (when approved) a second provider.
2. Use a **dedicated Telegram account** for the bot and channel, not the owner's main account, so a ban cannot cost the main account.
3. Keep Telegram traffic modest and polite (no bulk mirroring, no public sharing, no multi-user hosting).
4. The owner must explicitly accept the 5.2(e) risk before real data is stored. This is open question Q5, now with specific text to review.

---

## 2. Cloudflare Workers (Free plan)

All rows ✅ from Cloudflare developer docs (search-result excerpts of `developers.cloudflare.com/workers/platform/limits/` and `/pricing/`, 2026-12-21) unless marked.

| Limit | Free plan | Design impact |
|---|---|---|
| Requests | **100,000/day**, resets 00:00 UTC; Error 1027 when exceeded | Budget all clients (frontend polling, worker heartbeats, relay traffic). |
| CPU time per HTTP request | **10 ms** | Biggest risk: password hashing, JSON parsing of big payloads, hashing large bodies. Spike S1. |
| CPU time per Cron Trigger | 10 ms | Cron handlers must be tiny and page their work. |
| Subrequests per invocation | **50** external; 1,000 to Cloudflare services (the Workflows reference states this split) | Includes Telegram calls. D1 queries have their own cap below. |
| Memory per isolate | 128 MB | Do not buffer more than one 16 MiB chunk per request. |
| Request body | **100 MB** (Free plan) | Parts ≤ 16 MiB are well inside this. |
| Response body | No enforced limit (CDN cache limits apply) | Streaming downloads are allowed. |
| Workers Logs | 200,000 events/day, 3 days retention (pricing page). A third-party measurement article claims a change to a 0.5 GB/day ingestion allowance on 2026-12-01. ⚠️ Conflict, not resolved. | Do not rely on logs for audit. Audit events go to D1. |
| Workers KV | 1 GB, 100,000 reads/day, **1,000 writes/day**, 1,000 deletes/day, 1,000 list/day | Not suitable for per-request writes (rate limiting, sessions). |
| Queues | 10,000 operations/day | Possible later for fan-out; not needed for the baseline. |
| Durable Objects (SQLite-backed) | 100,000 requests/day, 13,000 GB-s/day, 5 GB SQL storage, 100,000 rows written/day, 50M rows read/day | Candidate for serialized per-vault coordination if D1 contention appears. Not in the baseline. |
| Script size | Official excerpts conflict (3 MB vs. 10 MB in different pages; a third-party article says 64 MiB). ⚠️ | Keep dependencies small. Immaterial for now. |
| Measured enforcement | A third-party test saw 225,027 requests on a free account in one day with no Error 1027 ⚠️ | **Do not rely on leniency.** Design to the documented limit. |

Cloudflare account creation and Workers Free use without a payment card: **❓ not verified.** The product pages describe a Free plan; whether signup is card-free in the owner's region must be confirmed by the owner (spike S9).

---

## 3. Cloudflare D1 (Free plan)

All rows ✅ from `developers.cloudflare.com/d1/platform/limits/` and `/pricing` unless marked.

| Limit | Free plan | Design impact |
|---|---|---|
| Rows read | **5,000,000/day** | Index every list/filter query. Never `COUNT(*)` large tables per request; keep counters. |
| Rows written | **100,000/day** | The tightest budget. Every INSERT/UPDATE (and likely index maintenance ❓) counts. See 3.1. |
| Storage | **500 MB per database**, 5 GB per account | Cap inline note storage (proposal: soft 300 MB). Show it in `/usage`. |
| Databases per account | 10 | One database for the baseline. |
| Max row/string/BLOB size | **2 MB** | Inline note limit must be well below this. Proposal: 512 KiB. |
| Max SQL statement | 100 KB | Large inserts must be batched. |
| Bound parameters per query | **100** | Bulk inserts limited to ~100 params per statement (e.g. 10 rows × 10 columns). Use `batch()`. |
| Queries per Worker invocation | **50** (Free) | Count them in handler design. A "list with joins" must be one query. |
| Columns per table | 100 | Fine. |
| `LIKE`/`GLOB` pattern | 50 bytes | Affects search design. |
| Concurrency | Each database is single-threaded and processes queries one at a time; overload returns an error | Long-running writes block everything. Batch in small chunks (~1,000 rows or fewer). |
| Time Travel (point-in-time restore) | **7 days** (Free), 10 restores per 10 min | Useful safety net, **not** a backup strategy. |
| Over-quota behaviour | Operations of that type fail until 00:00 UTC (Durable Objects docs state this explicitly; a third-party test saw D1 reads refused after exceeding the allowance ⚠️) | API needs a "budget exhausted" mode, not a crash. |
| Usage metrics | Query results expose `rows_read` / `rows_written` (billing is based on them per the D1 pricing page) | Lets the API measure real consumption per request. Spike S2. |

### 3.1 What the write budget means

100,000 rows/day is shared by everything: logins, session touches, audit events, job heartbeats, note saves, imports.

| Rule | Reason |
|---|---|
| Debounce editor autosave (≥ 5 s idle; client-side) | One note save may write a file row, a version row, a body row, counters and index entries (exact multiplier ❓). |
| Do not write on every authenticated request | `last_seen_at` updates at most once per 10 minutes per session. |
| Store only **failed** items per job; keep success as counters | A 10,000-file import must not write 10,000 job-item rows. |
| Job heartbeats update one row, at 30 s interval | |
| Import and bulk jobs read a **budget endpoint** and pause (`paused: daily_budget`) instead of failing | See `worker-protocol.md`. |
| Audit events only for security-relevant and mutating actions | Not for reads. |

**Measured locally (rev. 2, Miniflare/local SQLite, not production D1):** with a plausible schema (files, versions, bodies, usage counter, three indexes on `files`), one note **create** reported **11 rows written** (files 4, versions 3, bodies 2, counter upsert 2) and one note **edit** reported **8**. Index entries are counted. A 50-row list read **50 rows**; `COUNT(*)` over 202 rows read **202** (full scan). These confirm the design rules above (counters, no `COUNT(*)`, keep indexes few) but production D1 numbers are still unmeasured (spike S2 live).

Implied budget at ~8–11 rows per note write: roughly **9,000–12,000 note writes/day** would exhaust 100,000 rows (before logins, jobs and audit events). A 10,000-note import would consume about **all** of one day's write budget if every note is a new file with a version and body row. Imports must therefore be paced across days or slim the schema (for example, skip the version row for the first revision).

---

## 4. Compute for background jobs (not Cloudflare)

| Host | Facts | Marker |
|---|---|---|
| GitHub Codespaces | Personal Free plan includes **120 core-hours** and **15 GB-month** storage monthly (≈ 60 hours of a 2-core machine). Default idle timeout **30 minutes**. When quota is exhausted with no payment method, use is blocked. | ✅ [docs.github.com billing](https://docs.github.com/en/billing/concepts/product-billing/github-codespaces), [included usage](https://docs.github.com/en/codespaces/troubleshooting/troubleshooting-included-usage) |
| GitHub Actions (private repos, Free personal) | 2,000 minutes/month in GitHub's included-usage table. | ✅ [product usage included](https://docs.github.com/en/billing/reference/product-usage-included) |
| GitHub Git LFS (Free) | 10 GB storage, 10 GB bandwidth/month. | ✅ same table |

Observation: **GitHub Actions** (`workflow_dispatch` triggered through GitHub's API) is a better fit than Codespaces for unattended batch jobs (ephemeral, scriptable start, no idle-timeout dance). Codespaces fits interactive sessions. The worker protocol in `worker-protocol.md` is host-agnostic so either can be used. This is an owner decision (section 7, Q1).

---

## 5. Free hosting for a Docker app (relevant to Ignis)

| Finding | Marker | Source |
|---|---|---|
| Hugging Face Docker Spaces on free CPU appear to require a paid plan since about July 2026. Multiple users report the Docker SDK is marked "Paid", creation returns HTTP 402, and no announcement or pricing-page update was found. | ⚠️ | [HF forum thread](https://discuss.huggingface.co/t/docker-sdk-now-marked-as-paid-when-creating-a-new-space/177580) and related threads |
| Remaining no-card container tiers named by one vendor-comparison page: Render, Railway (after trial), Zeabur, Back4App, SnapDeploy. All sleep or cap hours (e.g. SnapDeploy: 100 hours/month, 512 MB, sleeps when idle). The page is published by a competing vendor; treat as a lead. | ⚠️ | [snapdeploy.dev comparison](https://snapdeploy.dev/blog/free-cloud-deployment-platforms-2026-comparison) |
| Persistent disk on those free tiers | Not verified. | ❓ | — |

Conclusion: **no free, card-free, always-on, persistent Docker host was identified.** This drives the Ignis recommendation (see `ignis-integration.md`).

---

## 6. Backup and recovery implications

1. D1 Time Travel (7 days) covers accidents, not account loss.
2. The **backup manifest** (JSON: vaults, entries, versions, object ↔ chunk references, checksums) must exist in at least two places that do not share a failure mode with D1.
3. Proposed "recovery anchor" (needs spike S3): after each backup, upload the manifest to the Telegram channel and **pin that message**; `getChat` on a channel returns the pinned message ❓, giving a way to find the latest manifest's `file_id` even if D1 is gone. Also let the owner download the manifest to their own machine from the dashboard.
4. Candidate second byte stores (none researched in depth): Git LFS (10 GB free ✅), D1 inline storage for text, Google Drive or similar with OAuth ❓. Decision deferred (Q4).

---

## 7. Decisions and open questions

### 7.1 Proposed decisions (to confirm)

| ID | Decision | Alternative |
|---|---|---|
| D1 | Same-origin proxy: the Next.js app forwards `/api/*` to the Worker so the session cookie is first-party. | Custom domain shared by both (costs money) or bearer tokens in JS storage (weaker). Cross-site cookies between `*.vercel.app` and `*.workers.dev` are fragile in modern browsers ❓. |
| D2 | Notes ≤ 512 KiB stored inline in D1; everything else in Telegram chunks. | Everything in Telegram (slower, rate-limited). |
| D3 | 16 MiB chunks. | Local Bot API server for >50 MB single messages (needs a host). |
| D4 | Worker relays all Telegram traffic through the API (secret stays in one place; usage accounted). | Let the job runner hold the bot token (fewer API requests, more secret exposure). |
| D5 | Import always creates a **new** vault. `obs-web` is never modified. | Merge modes later. |
| D6 | Small-attachment packing is **deferred**; revisit if Telegram's message rate becomes the bottleneck. | Pack small blobs now (more complex GC). |
| D7 | Tree stored as `parent_id` + `name` (path is derived) so folder renames are O(1) writes. | Path column (rename rewrites every descendant row; hits the write budget). |

### 7.1a Revision 2 changes to decisions

See `architecture-decisions.md` for the authoritative list. Summary: D4 is unchanged; D2 gains a backup requirement (inline notes live only in D1, so backups must include their content); a second storage provider is now a design requirement, not an option; password hashing is constrained by a documented 100,000-iteration cap on Workers PBKDF2 (section 8.1).

### 7.2 Questions only the owner can answer

| ID | Question |
|---|---|
| Q1 | **Resolved (rev. 2):** Codespaces, started manually; GitHub Actions optional later. |
| Q2 | Is a custom domain acceptable at any point? (It changes D1 and Ignis gateway options.) |
| Q3 | Will you accept the single-channel Telegram risk with a manifest copy kept on your own machine, or do you want a second byte store in Phase 2? |
| Q4 | Which second store, if any (Git LFS, Google Drive, other)? |
| Q5 | After reading section 1.4 (clause 5.2(e) names "cloud storage sites"; clause 6.3 allows Telegram to delete files at any time; clause 10 allows banning the account and channels): do you accept this risk, and will you use a dedicated Telegram account for the bot and channel? |
| Q6 | **Resolved (rev. 2):** local setup script, no HTTP bootstrap route. |
| Q7 | Does Cloudflare account creation in your region work without a card? |

---

## 8. Spikes required before dependent design is final

Each spike is a small throwaway experiment against real services, run by the owner or in a scratch environment. Results get recorded in this file.

| ID | Question | Pass criteria |
|---|---|---|
| S1 | Does PBKDF2 (WebCrypto) at the chosen iteration count fit in the Free plan's 10 ms CPU? | Login succeeds repeatedly without Error 1102. If not: lower iterations within accepted security bounds, or move hashing off the request path (e.g. hash in the frontend's server runtime). |
| S2 | What are real `rows_written` per note save, per import file, per login? | Numbers recorded from D1 `meta`. Replaces illustrative arithmetic in 3.1. |
| S3 | Telegram behaviour: channel send rate, 429 handling, `message_id`/`file_id` capture, `getFile` on a 16 MiB chunk, `deleteMessage`, `pinChatMessage` + `getChat` pinned message, can a bot read channel history? | All recorded with request/response shapes (secrets redacted). |
| S4 | Can the Worker stream a 16 MiB multipart `sendDocument` within memory/CPU limits? | 20 consecutive uploads succeed. |
| S5 | Can the Worker stream a 16 MiB chunk download with Range support within limits? | 20 consecutive downloads, hash matches. |
| S6 | Is SHA-256 over a 16 MiB body feasible in the Worker (streaming digest) within CPU? | Hash matches; no Error 1102. |
| S7 | D1 `FTS5` availability and rows-read cost for search. | Query works on a 5,000-note sample. |
| S8 | Path edge cases: Unicode normalization, case collisions, trailing dots/spaces, very long paths, round-trip through D1. | Byte-exact round-trip of a corpus. |
| S9 | Cloudflare signup without a card (owner confirms). | Owner confirmation. |
| S10 | Codespaces/Actions: can the job runner reach the Worker and Telegram reliably, and what is the idle behaviour during a long import? | A 1 GB test import completes. |

### 8.1 Spike results (2026-12-21, rev. 2)

**Honest summary: no live spike could run from this environment.** The sandbox cannot reach `api.telegram.org`, `core.telegram.org` or any Cloudflare endpoint (HTTP status 000 on all four hosts tested), and I have no access to your Cloudflare account or a bot token. What I could run is below, clearly separated from what is still unproven. The runnable kit is in `spikes/` (see `spikes/README.md`).

| Spike | Live result | What actually ran here | Result | What is NOT proven |
|---|---|---|---|---|
| S1 PBKDF2 vs 10 ms CPU | **Not run** | Node 22 WebCrypto, `PBKDF2-SHA-256`, 1 vCPU Intel Xeon 2.3 GHz sandbox, CPU time, median of 7 runs | 20,000 iterations: 2.6 ms. 60,000: 7.6 ms. **100,000: 12.5 ms.** 600,000: 76.0 ms. | This is a proxy on different hardware; Workers CPU accounting and speed are unknown. **At 100,000 iterations the proxy already exceeds 10 ms.** |
| S1 side finding | — | Search of third-party sources | Several third-party sources (project release notes, library docs) report that Workers' WebCrypto **rejects PBKDF2 above 100,000 iterations** ⚠️. The local Miniflare runtime accepted 600,000, so the local run does not reproduce that cap. | Official Cloudflare confirmation not found. OWASP's current PBKDF2-SHA256 recommendation is 600,000 iterations, so a 100,000 cap would be well below it. |
| S2 D1 rows written/read | **Not run** | Local D1 (Miniflare via Wrangler 4.176.1), schema with 4 tables and 3 indexes on `files` | Note create: **11** rows written (4/3/2/2 per statement). Note edit: **8**. 50-row list: **50** rows read. `COUNT(*)` on 202 rows: **202** rows read. | Local counters, not Cloudflare billing. Production may differ. |
| S3 Telegram live behaviour | **Not run** | `spikes/s3-telegram/spike.mjs` self-tested against an in-memory mock (`selftest.mjs`): 1 KiB / 1 MiB / 16 MiB round trips with matching hashes, 21 MiB getFile refusal, 51 MiB upload refusal, 429 handling, pin + `getChat` read-back, delete | **Script logic passes against the mock (10/10 steps).** | The mock encodes my assumptions from the FAQ. It proves nothing about Telegram. All S3 questions remain open until you run the script against a real test channel. |
| S4 Worker → Telegram 16 MiB upload | **Not run** | `spikes/worker-spikes` run in local `wrangler dev` against the mock | 16 MiB body accepted, forwarded as multipart, message and `file_id` returned. | Memory, CPU and subrequest limits are not enforced locally. |
| S5 chunk download | **Not run** | Same kit, mock | 16 MiB streamed back; SHA-256 equals the original. | Same. |
| S6 streaming SHA-256 | **Not run** | Same kit, `crypto.DigestStream` | Hash of a 16 MiB random file equals `sha256sum` output. | CPU cost on Workers Free. |
| S7 FTS5 | Not run | — | — | — |
| S8 path round-trip | Not run | — | — | — |
| S9 card-free Cloudflare signup | Not run | — | Needs your confirmation. | — |
| S10 runner reliability | Not run | — | — | — |

Failures and corrections found while testing:
1. My first self-test hung. Cause: I used a blocking child process while the mock server lived in the same process. Fixed by using an async spawn. (Test harness bug, not a design bug.)
2. **Design defect found on review:** revision 1 said backups "never contain file bytes". Small notes live inline in **D1 only**, so a metadata-only backup would not contain note content. Fixed in revision 2 (backup includes inline content and versions).

---

## 9. Sources (retrieved 2026-12-21)

- Telegram Bots FAQ: https://core.telegram.org/bots/faq ✅ (full page fetched)
- Telegram `sendDocument`: https://core.telegram.org/bots/api/methods/senddocument.md ✅ (excerpt)
- Telegram Bot Platform Developer Terms: https://telegram.org/tos/bot-developers ✅ (full text, stored copy dated 2026-10-27)
- Telegram Terms of Service: https://telegram.org/tos ✅ (read earlier; not re-read in rev. 2)
- Obsidian Terms of Service (last updated 2025-02-20): https://obsidian.md/terms ✅ (full text, read via the French-locale URL, English content)
- Bot API method mirrors (`deleteMessage`, `getChat`, `retry_after`): various ⚠️
- PBKDF2 100,000-iteration cap on Workers: third-party release notes and library docs ⚠️
- Cloudflare Workers limits: https://developers.cloudflare.com/workers/platform/limits/ ✅ (excerpts)
- Cloudflare Workers pricing: https://developers.cloudflare.com/workers/platform/pricing/ ✅ (excerpts)
- Cloudflare D1 limits: https://developers.cloudflare.com/d1/platform/limits/ ✅ (excerpts)
- Cloudflare D1 pricing: https://developers.cloudflare.com/d1/platform/pricing ✅ (excerpts)
- Cloudflare Durable Objects pricing: https://developers.cloudflare.com/durable-objects/platform/pricing ✅ (excerpt)
- GitHub Codespaces billing: https://docs.github.com/en/billing/concepts/product-billing/github-codespaces ✅
- GitHub included usage: https://docs.github.com/en/billing/reference/product-usage-included ✅
- Ignis docs: https://ignis.thiefling.com/docs/ ✅ (overview, requirements, deploy, authentication, limitations pages fetched)
- Third-party Workers Free measurement: https://dev.to/devopsdaily/cloudflare-workers-free-plan-limits-measured-1phj ⚠️
- Hugging Face forum threads: https://discuss.huggingface.co/t/docker-sdk-now-marked-as-paid-when-creating-a-new-space/177580 ⚠️
- Free hosting comparison: https://snapdeploy.dev/blog/free-cloud-deployment-platforms-2026-comparison ⚠️
- Local Bot API server READMEs (forks of `tdlib/telegram-bot-api`) ⚠️

Not read: the Telegram Bot API reference itself (`core.telegram.org/bots/api`; the fetch tool could not open it directly), Obsidian's separate license page.