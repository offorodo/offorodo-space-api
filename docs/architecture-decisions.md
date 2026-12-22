# Architecture Decisions — Offorodo Space

| | |
|---|---|
| **Status** | Decision record, revision 2. **Design only. Nothing is implemented or deployed.** |
| **Date** | 2026-12-21 |
| **Repositories** | `offorodo-space` (frontend), `offorodo-space-api` (this backend), `offorodo-space-worker` (Python runner). None was inspected. |
| **Evidence** | `research-and-platform-limits.md` (sources, spike results), `api-contract.md`, `worker-protocol.md`, `ignis-integration.md`, `../spikes/README.md` |
| **Honest status line** | Documentation reading and local simulations were done. **No live Telegram, Cloudflare-runtime or Ignis test has run.** |

---

## 1. Owner decisions (approved)

| ID | Decision | Effect |
|---|---|---|
| OD-1 | Worker = **GitHub Codespaces, started manually** for heavy jobs. GitHub Actions stays an optional alternative. | The API never starts a worker. The UI shows "worker not running" with instructions. |
| OD-2 | Storage = **private Telegram first, designed for a second provider.** Downloadable backups. **Never auto-delete backups.** | Multi-replica storage model from migration one. Owner-downloadable export and manifest. No pruning job exists. |
| OD-3 | Auth = **secure one-time owner bootstrap, preferably a local setup script.** | No HTTP bootstrap route. Script emits SQL the owner applies. |
| OD-4 | **Cloudflare Workers + D1 only.** No R2, no paid service, no payment card. | All budgets are Free-plan budgets. |
| OD-5 | **Ignis: investigate feasibility before implementation. Never compromise persistent storage or authentication.** | Ignis is optional, session-based, owner-only, API remains the source of truth. |
| OD-6 | **Do not build the full system yet. Report real results. No deployment or paid resources without approval.** | Gates in section 6. |

---

## 2. Findings that changed the design

| # | Finding | Evidence | Change made |
|---|---|---|---|
| F1 | **Telegram's Bot Developer Terms name "cloud storage sites" as a prohibited use (5.2(e)); allow deleting files at any time (6.3); allow banning the account and channels (10).** | Full text read 2026-12-21. | Telegram demoted to a **best-effort** provider. Dedicated Telegram account required. Second provider and owner-downloaded backups become mandatory durability mechanisms. Owner must explicitly accept the risk (Gate G2). |
| F2 | Workers PBKDF2 reportedly rejects >100,000 iterations (below OWASP's 600,000), and a local proxy measured 100,000 iterations at 12.5 ms CPU vs a 10 ms budget. | Third-party sources ⚠️; local timing. Not confirmed on the real runtime. | Pepper + 14-char minimum + pre-hash throttling are specified as compensating controls. Spike S1 is Gate G1. Fallback options in 4.3. |
| F3 | **Design defect in revision 1:** backups excluded inline note content, which exists only in D1. | Found on review. | Backups now include inline bodies and versions; contract, protocol and research docs corrected. |
| F4 | Old Telegram messages probably cannot be deleted through the Bot API (48-hour limit reported by mirrors). | ⚠️ unconfirmed. | No deletion in Phase 1; abandoned uploads stay unreferenced. |
| F5 | One note save costs **8–11 D1 rows written** (index entries counted), local simulation. 100,000/day is therefore ≈ 9,000–12,000 saves/day. | Local Miniflare. | Imports are paced across days; counters instead of `COUNT(*)`; client-side autosave debounce; per-item success rows are not stored. |
| F6 | Obsidian's terms forbid making the Software available to third parties and using it to provide a service for others. | Full text read. | Ignis is **single-owner only**; the P3 multi-user feature excludes Ignis. |
| F7 | No free, no-card, always-on, persistent Docker host for Ignis was found; HF Docker Spaces appear paid since ~July 2026 (⚠️). | Forum reports. | Ignis is an on-demand session, never a service. |
| F8 | A cross-site session cookie between `vercel.app` and `workers.dev` is fragile in modern browsers. | General knowledge ❓ (not tested). | Same-origin proxy through the Next.js app (ADR-02). |

---

## 3. Final architecture (proposed)

```
Browser ──► Vercel (Next.js, same-origin /api proxy) ──► Cloudflare Worker API ──► D1  (metadata, inline notes ≤512 KiB, usage, jobs)
                                                                │
                                                                ├──► Storage provider A: private Telegram channel (best-effort, 16 MiB chunks)
                                                                └──► Storage provider B: reserved (second replica; not chosen yet)

Owner (manual) ──► GitHub Codespaces: Python worker ──pull──► API /api/v1/worker/*  (claim, lease, heartbeat, checkpoint)
                                                      └────► storage relay through the API (the Telegram token never leaves the API)

Owner's machine ◄── downloadable export ZIP (bytes) + backup manifest (metadata + inline notes)   ← the durability anchor

Optional, owner-only, on demand: Ignis session (local or Codespace) ⇄ sync endpoints ⇄ API
```

Principles:
1. **The API is the single source of truth** for identity, authorization, metadata and job state.
2. **The worker proposes, the API decides.** Success needs API-side verification.
3. **No component trusts Telegram for durability.** Durability = ≥2 independent copies, one of which is under the owner's control.
4. **Everything is budgeted.** The API tracks and respects daily D1/request budgets and pauses jobs rather than failing.
5. **Nothing destructive by default.** Soft delete; no automatic deletion of backups or storage; imports create new vaults.

---

## 4. Decision records

Status key: **Approved** (owner), **Proposed** (my recommendation, not yet confirmed), **Gated** (cannot be finalised until a spike or owner answer).

### ADR-01 Platform: Workers + D1, single database — Approved
Free-plan limits are tight but adequate for a single owner (research doc §2–3). Alternative rejected: R2 (card), Durable Objects as primary store (not needed yet).

### ADR-02 Same-origin API proxy — Proposed
The Next.js app forwards `/api/*` to the Worker so the session cookie is first-party (`__Host-os_session`, `HttpOnly; Secure; SameSite=Lax`). Costs one extra hop and Vercel proxy usage. Alternatives: custom domain (cost), bearer tokens in browser storage (weaker). **Not tested.**

### ADR-03 Authentication — Approved scope, Gated on S1
Single owner, no registration, session cookie plus bearer for tools, sessions stored hashed, CSRF + Origin checks, throttling before hashing. Password verification must fit the Free plan's CPU budget (spike S1).

### ADR-04 Owner bootstrap by local script — Approved
`scripts/bootstrap-owner.mjs` emits SQL guarded by `WHERE NOT EXISTS`; the owner applies it with Wrangler; no secret or route exists in the Worker. Details: `api-contract.md` §2.6.

### ADR-05 Notes: inline ≤ 512 KiB in D1, byte-exact — Proposed, Gated on S8
Keeps most imports off Telegram's ~1 msg/s rate. Costs D1 space (500 MB DB cap; soft cap proposed at 300 MB) and writes. Byte-exact round trip of Unicode/CRLF content must be verified (S8); otherwise store as BLOB.

### ADR-06 Storage provider interface with replicas — Approved (OD-2)
`storage_replicas` table and provider interface exist from the first migration. Only Telegram is implemented first.

### ADR-07 Telegram as best-effort provider A — Approved scope, Gated on S3 + G2
16 MiB chunks, caption metadata, hash verification, rate pacing, no deletion. Dedicated Telegram account. Owner accepts clause 5.2(e)/6.3/10 risk before real data is stored.

### ADR-08 Second provider — Approved in principle, provider **not chosen**
Candidates (none validated): Git LFS on a private GitHub repo (10 GB free per GitHub's table; GitHub's acceptable-use terms for this not read), Google Drive via OAuth (limits/terms not researched), or the owner's own disk via the downloadable export as an interim "provider". **Owner decision needed (G3).** Until then the interim durability rule applies (ADR-09).

### ADR-09 Interim durability rule — Proposed
While only Telegram exists, every object is labelled `single_copy` in the API and UI, and the dashboard prompts for a **verified export download** after any large import and on a regular rhythm the owner sets. No export is ever deleted automatically.

### ADR-10 Backups include inline content; manifests are downloadable — Approved (OD-2) with defect fix
`full` backup = D1 data (including inline bodies/versions) + reference map. Recovery anchor (pinned manifest message) is **unproven** (S3); the owner-downloaded manifest is the reliable anchor. No automatic pruning.

### ADR-11 Worker: pull model, leases with fencing, manual Codespaces — Approved (OD-1)
Protocol `1` in `worker-protocol.md`. Worker relays storage through the API. A worker can disappear at any time; checkpoints and idempotent batches make that safe.

### ADR-12 Imports create new vaults only — Proposed (strongly)
Guarantees `obs-web` and any existing vault cannot be modified by an import. Merge modes require a separate approval.

### ADR-13 Soft delete everywhere; no automatic byte or backup deletion — Approved (OD-2, OD-6)
Permanent delete needs a confirmation header and still does not remove stored bytes in Phase 1.

### ADR-14 Ignis: optional, owner-only, session-based — Approved scope (OD-5), Gated on I1–I7
See `ignis-integration.md`. If Ignis fails or is unsuitable, nothing else changes.

### ADR-15 Contract-first compatibility across repositories — Proposed
OpenAPI file generated from `api-contract.md`; the frontend and worker run contract tests against mock servers; versions pinned (`X-API-Version`, `X-Worker-Protocol`).

---

## 4.3 If spike S1 fails (password hashing does not fit)

| Option | Notes |
|---|---|
| A. PBKDF2 at the highest iteration count that fits, with a pepper, ≥14-char passphrase, pre-hash throttling | Weaker than the 600,000-iteration guidance; compensated but a documented risk. Owner must accept. |
| B. Passkey/WebAuthn for the single owner (no password hash; ECDSA signature verification) | Strong; avoids the problem. Added complexity; recovery story needed (recovery codes). CPU cost of signature verification unmeasured. |
| C. `scrypt` through Node compatibility in Workers | Availability and CPU unverified. |
| D. Move hashing off the Worker | Rejected: puts credential verification in another repo. |
| E. Paid Workers plan | Excluded by OD-4. |

---

## 5. Cross-repository compatibility

| Repo | Owns | Talks to | Must not do |
|---|---|---|---|
| `offorodo-space` (frontend) | UI, same-origin proxy, editor | `/api/v1/*` only | Talk to Telegram, the worker, or Ignis (except the Ignis launch URL); store secrets in the browser; trust any id it generates. |
| `offorodo-space-api` | Auth, D1, authorization, storage providers, job state, usage, audit, sync, budgets | D1, Telegram, GitHub (never, in baseline) | Expose Telegram identifiers; delete bytes or backups automatically; accept worker claims without verification. |
| `offorodo-space-worker` | Extraction, hashing, ZIP creation, verification work | `/api/v1/worker/*` with a scoped credential | Hold the Telegram token; decide success; touch any vault other than the job's target; run as a service. |

Versioning: `X-API-Version: 1`, `contract_version` in `GET /status`, `X-Worker-Protocol: 1`. Additive changes only within a version. Changes go to `docs/contract-changelog.md`.

Fixtures: one shared set of JSON fixtures (login, note CRUD, upload session, job lifecycle, error shapes, import report) consumed by all three repositories' tests.

---

## 6. Gates before building

| Gate | Needed before | What must be true |
|---|---|---|
| **G0** | Anything | Owner reviews this document and the four docs; confirms or edits ADR statuses. |
| **G1** | Authentication code | Spike S1 run on the real Workers runtime (owner-approved throwaway Worker). A hashing option (4.3) chosen. |
| **G2** | Any real file stored in Telegram | S3 run against a test channel; owner reads clauses 5.2(e), 6.3, 10 and accepts the risk; dedicated Telegram account created. |
| **G3** | "Ready for important data" claim | Second provider chosen **or** the owner confirms an export-download routine as the interim durability plan. |
| **G4** | Deploying anything | Explicit owner approval; no card-dependent resources; D1 database id supplied by owner. |
| **G5** | Any Ignis implementation | I1–I7 pass; owner confirms single-owner-only use. |

Work that can start after G0 and G1 without touching Telegram: schema and migrations, auth, vaults, notes (inline), versions, bookmarks/resources/tasks, jobs and worker protocol against a mock provider, usage counters, import/export logic with a mock provider. This is all testable with mocks; none of it would be called "working with Telegram".

---

## 7. Invariants (never violated)

1. `obs-web` is never modified, overwritten, deleted or converted. Importing it creates a new vault; the original is untouched. Deleting the original requires explicit owner approval and a verified off-site backup.
2. No destructive schema change; migrations are append-only.
3. No automatic deletion of backups, exports or stored bytes.
4. No Telegram identifier, token, or provider URL reaches a browser or a worker.
5. No success is reported without verification (`hash_verified` for worker-written objects).
6. No claim that Telegram, Ignis, Codespaces, Cloudflare limits or the recovery anchor "work" until a live test has passed.
7. No deployment, paid resource, or card-dependent signup without explicit approval.

---

## 8. Unresolved questions

| ID | Question | Blocks |
|---|---|---|
| U1 | Will you run the spikes (S3 on your machine/Codespace; S1, S2, S4–S6 on a throwaway free Cloudflare Worker), or approve me to guide you through them? | G1, G2 |
| U2 | Do you accept the Telegram terms risk (F1) and will you use a dedicated Telegram account? | G2 |
| U3 | Which second provider, or confirm the export-download interim plan? | G3 |
| U4 | If S1 fails: option A (accept weaker hashing with compensating controls) or B (passkey)? | G1 |
| U5 | Does Cloudflare signup work for you without a card? | G4 |
| U6 | Is the Ignis shim acceptable under Obsidian clause (ii)? Ask Ignis's maintainer or Obsidian support. | G5 |

---

## 9. What is verified, what is not

| Verified (read in official docs) | Not verified |
|---|---|
| Telegram: 20 MB `getFile` download, 50 MB upload, persistent `file_id`, send-rate guidance, Bot Developer Terms text | Real Telegram behaviour of any kind (no live test), 429 handling on channels, pinned-message anchor, deletion rules |
| Cloudflare Workers/D1 Free limits (excerpts) | Real Workers CPU for hashing, real D1 rows-written, memory/subrequest behaviour under 16 MiB transfers, PBKDF2 iteration cap |
| Ignis requirements, deployment model, no built-in auth | Any Ignis run, hosting option, sync agent |
| Obsidian terms text | Legal interpretation; clause (ii) question |
| Local simulation: D1 counters, PBKDF2 proxy timing, script logic against mocks | Anything on production services |