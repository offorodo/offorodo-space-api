# Ignis Integration

| | |
|---|---|
| **Status** | Research findings (verified from Ignis docs) + **proposed** integration design. **Nothing here is implemented or tested.** |
| **Date** | 2026-12-21 (revision 2, same day) |
| **Revision 2** | Obsidian terms read in full (section 1a). Owner decision recorded: investigate feasibility before any implementation; never compromise persistent storage or authentication. No Ignis spike has been run. |
| **Ignis version read** | v0.9.1 (docs show Obsidian 1.15.1, image `nobbe/ignis`) |
| **Repository inspected?** | No. `offorodo-space-api` and the frontend were not accessible. |
| **Companion docs** | `api-contract.md` (sections 12–13), `worker-protocol.md`, `research-and-platform-limits.md` |

**Bottom line.** Ignis can be a useful *optional* editor for Obsidian-compatible vaults, but it cannot be the foundation of Offorodo Space under the free/no-card constraints. It needs a Docker host with a real filesystem, has no authentication, and no always-on free host that meets your constraints was found. The recommended path: store vaults in the API (the source of truth), give the frontend its own Markdown editor first, and offer Ignis only as an on-demand session whose files are synchronized from and back to the API.

---

## 1. What Ignis is (verified)

Sources: https://ignis.thiefling.com/docs/ pages Overview, Requirements, Deploy with Docker, Authentication, Limitations (fetched 2026-12-21; the site served stored copies dated 2026-12-12 to 2026-12-20).

| Fact | Detail |
|---|---|
| Purpose | A harness that runs Obsidian in a browser by shimming the Electron APIs, so Obsidian's UI, themes and most plugins work natively in a modern browser. |
| Delivery | A **self-hosted server shipped as a Docker container** (`nobbe/ignis`, amd64/arm64). There is no hosted service. |
| First start | The container downloads Obsidian and the `obsidian-headless` CLI; Obsidian is cached in a volume. An offline mode accepts a pre-downloaded Obsidian `.deb`. |
| Storage model | Vaults are **ordinary files on a mounted directory** (`./vaults:/vaults`, one sub-folder per vault). Ignis state lives in `/app/data`. Ignis watches every file in an open vault for changes. |
| Authentication | **None built in.** Docs: do not expose it to the internet without auth; anyone with the URL can read and write every file in the vault. Suggested fronting: reverse proxy with Basic Auth, Authelia/Authentik/OAuth2 Proxy, VPN (Tailscale/WireGuard), Cloudflare Access. Example Caddy stacks exist. |
| TLS | Serves plain HTTP. Obsidian needs a **secure context** (HTTPS or `localhost`) for several features. |
| Backups | None built in. |
| Read-only vaults | Not enforced by Ignis; must be enforced by the filesystem/mount. |
| Known gaps | Plugin secrets stored by Electron `safeStorage` become **plaintext** in the browser shim; no system trash (deleted files go to the vault's `.trash`); no access to files outside the vault; pop-out windows, native menus, some web-viewer features unavailable. |
| Multi-tab / multi-device | Live editing of the same vault in several tabs and devices. |
| Pluggable storage backend | **Not documented.** Ignis reads and writes a real filesystem. |

### What this means for the requirements

| Requirement | Finding |
|---|---|
| Hosted browser Obsidian | Possible, but only where someone runs the Docker container. |
| Persistent storage | The persistence is a mounted filesystem. A host that loses its disk loses the vault unless it is also stored elsewhere (our API). |
| Telegram-backed filesystem | **Not supported** by anything read. Ignis would need a sync layer between a local directory and the API. This is **not implemented** and must not be described as a Telegram-backed filesystem. |
| Protected by the central auth gateway | Requires a proxy in front of Ignis (Ignis has none). |
| Free, no card, no 24/7 laptop | See section 2. |

Obsidian's terms are now read (section 1a).

## 1a. Obsidian licensing (terms read 2026-12-21)

Source: https://obsidian.md/terms, last updated 2025-02-20 (the version history says Obsidian became free for commercial use on that date). This is a plain reading, not legal advice.

| Clause | Reading | Effect on this project |
|---|---|---|
| License is **per user**; one registered user may use it on multiple computers | Only the registered user may access the Software. | A single-owner setup fits. |
| Software license: install and execute on **machines operated by or for you**, solely so **you** can use the Services | A codespace or local machine that you start for yourself plausibly counts as "operated for you". | Local mode and an owner-started Codespaces session are consistent with this reading. |
| Restriction (i): do not "make any of them available for access by third parties" | Giving anyone else access to an Ignis-served Obsidian violates it. | **No multi-user Ignis.** The P3 "additional users" feature must not extend to Ignis unless each person has their own session on their own license. |
| Restriction (v): do not use the Software to "provide a service for others" | Same direction. | Do not offer Ignis access as a service. |
| Restriction (ii): do not "create derivative works … or otherwise modify" the Software | Ignis runs Obsidian's code in a browser with shimmed Electron APIs. Whether that counts as modification is **unclear to me**. | Unresolved; ask Ignis's maintainer or Obsidian support before relying on it. I cannot settle it. |
| Restriction (ix): do not interfere with "authentication mechanisms" | Obsidian's own account features (Sync, Publish) are outside this project. | Do not integrate Obsidian Sync/Publish accounts into the gateway. |

Conclusion: **single-owner, on-demand use is the only mode this design supports.** The Ignis feature stays behind a hard "owner only" check.

---

## 2. Hosting options against your constraints

| Option | Meets "no card"? | Meets "not 24/7 laptop"? | Persistent disk? | Verdict |
|---|---|---|---|---|
| Hugging Face Docker Space (free) | n/a | yes | yes (buckets) | **Not viable.** Docker Spaces appear to require a paid plan since about July 2026 (community reports; no official announcement found). ⚠️ |
| Render / Railway / Zeabur / Back4App / SnapDeploy free tiers | Reported no-card ⚠️ | Hosted | **Unverified** | Sleep or cap hours (SnapDeploy: 100 h/month, 512 MB, sleeps). Source is a competitor's comparison page. Not a dependable permanent host. |
| Oracle / Cloud Run / Azure | No (card) | — | — | Excluded by constraint. |
| GitHub Codespaces as a **permanent** host | Yes | Hosted | Per-codespace disk | **Excluded** (your rule). Also: 120 core-hours/month free, 30-minute default idle stop, and blocked when quota is exhausted. |
| GitHub Codespaces as an **on-demand session** | Yes | Hosted | Disk is disposable here by design | Feasible. Vault state is hydrated from the API and flushed back (section 4). |
| Owner's own machine, on demand (`localhost`) | Yes | Yes (runs only when used) | Local disk, disposable | Feasible and simplest. Docker required. `localhost` is a secure context. |

**Conclusion:** no free, no-card, always-on, persistent Docker host was found. Design Ignis as a **session**, not a service.

---

## 3. Recommended phasing

Owner decision (recorded): **investigate feasibility before any implementation. Never compromise persistent storage or authentication.** In practice: the API remains the only source of truth; the Ignis host holds disposable copies; no Ignis URL is ever reachable without the gateway or `localhost` binding.

| Phase | What | Dependence on Ignis |
|---|---|---|
| A (with API P0–P1) | The frontend's own Markdown editor over `/notes/:id` and `/files`. Vaults stored in the API; Obsidian-compatible bytes preserved. | None. |
| B (API P2) | Sync endpoints (`api-contract.md` §12): manifest, change feed, push with base revisions, scoped sync tokens. Needed anyway for any offline or desktop client. | None. |
| C (API P3) | **Ignis session, local mode**: owner runs Ignis in Docker on their own machine; a small sync agent mirrors one vault between the API and the local `vaults/` directory. | Optional. |
| D (API P3) | **Ignis session, Codespaces mode**: same agent inside a short-lived codespace, reachable through a gated URL. | Optional; needs spikes I1–I6. |

Rule: if Ignis breaks, is unavailable, or changes its storage model, nothing else in Offorodo Space is affected.

---

## 4. Architecture (proposed)

```
Browser ──► Offorodo frontend (Vercel) ──► API (Cloudflare Worker) ──► D1 + Telegram
                │                              ▲
                │ launch_url (one-time)        │ sync token (scoped to one vault, ≤ 4 h)
                ▼                              │
        Ignis host (local or Codespace)        │
        ┌───────────────────────────────┐      │
        │ reverse proxy (auth gate)     │      │
        │      │                        │      │
        │   Ignis container ◄── bind ──►│ sync agent ──┘
        │      │      mount: ./vaults/<name>
        └───────────────────────────────┘
```

Components:

- **Source of truth:** the API (D1 for small text, Telegram objects for the rest).
- **Sync agent:** a small program on the Ignis host (language open; Python fits the existing worker stack). It is **not** part of the API repo and is not an always-on service. It runs only while the session runs.
- **Ignis container:** unmodified upstream image; vault directory bind-mounted; no Offorodo secrets inside the container.
- **Auth gate:** a reverse proxy in front of Ignis (section 6).

### 4.1 Session lifecycle

| State | What happens |
|---|---|
| `requested` | User clicks "Open in Ignis" for one vault; API creates `ign_…` (`POST /ignis/sessions`) and a sync token (`POST /vaults/:id/sync-tokens`). |
| `starting` | Agent starts, reads the manifest (`GET /vaults/:id/sync/manifest`), downloads missing/changed files into `vaults/<vault name>/`, verifies each SHA-256, starts Ignis (or confirms it is running). |
| `ready` | Agent reports ready (heartbeat to the API); `POST /ignis/sessions/:id/launch` becomes available. |
| `syncing` | Agent watches the directory; pushes local changes; pulls remote changes (section 5). |
| `stopping` | User stops, host idles out, or token expires: the agent performs a **final flush**, verifies the push results, then shuts down. |
| `stopped` / `failed` | Terminal. The API records the last successful sync sequence. |

If the host dies without a final flush, the unpushed local edits are lost with the host disk. Mitigations: push on a short debounce (e.g. 5 s after last change); show `last_synced_at` in the UI; warn on stop if unpushed changes exist.

### 4.2 Sync protocol use

All paths use the Sync endpoints in `api-contract.md` §12:

1. `GET …/sync/manifest` (paginated) → hydrate.
2. Remember `change_seq` from the manifest.
3. **Push** local edits: `POST …/sync/push` with `base_revision` per file.
4. **Pull** remote edits: `GET …/sync/changes?since=<seq>` every 30 s (cheap when nothing changed).
5. Large or binary files: use the upload endpoints (`api-contract.md` §5.2), then reference them in `push`.

### 4.3 Conflict rules (never lose data)

| Situation | Behaviour |
|---|---|
| Same file changed locally and remotely | Agent keeps the **local** file in place and writes the remote version next to it as `name (conflict <UTC timestamp>).ext`; the API receives the local version only if its `base_revision` matches, otherwise `status: conflict` is returned and the agent leaves both files on disk for the user. |
| Remote delete, local edit | Local edit wins; file is re-created on push. |
| Local delete, remote edit | File is **not** deleted remotely; it reappears locally on next pull (user decision needed). |
| Rename detection | The agent treats a rename as delete + create unless the API's `rename` op is available; content hashes make duplicates cheap. |
| Case/Unicode collisions on the host filesystem | If the host filesystem cannot hold both names, the agent stops syncing those paths, reports them, and leaves the API copy untouched. |

The agent **never** rewrites file contents (no line-ending conversion, no frontmatter handling).

### 4.4 What gets synced

| Path | Policy |
|---|---|
| Markdown and attachments | Yes. |
| `.obsidian/**` | Yes (configuration must be preserved). Exception under review: plugin `data.json` files may hold secrets, which Ignis stores in plaintext (Ignis limitation). Default proposal: sync them (preservation first), but warn the owner when a plugin data file looks like it contains tokens. Owner decision Q-I1. |
| `.obsidian/workspace*.json` | Synced but **excluded from conflict warnings** (changes constantly). |
| `.trash/**` | Synced as ordinary files. |
| `.git/**` | Excluded by default (can be huge); owner can enable. |
| Symlinks | Never created or followed. |

### 4.5 Ignis' own file watching

Ignis watches every file; a large vault can exceed host `fs.inotify.max_user_watches` (the docs describe the symptom and the sysctl fix). Codespaces and local machines may need that setting for big vaults. Ignis documents an ignore-paths setting for performance.

---

## 5. Existing `obs-web` vault

- It is **never** the target of an import, a sync write that is not an intentional user edit, or a conversion.
- Step 1: import `obs-web` into a **new** vault (`obs-web-imported`) through the import flow (`api-contract.md` §8). The original source stays untouched.
- Step 2: verify the import (counts, hashes, byte-exact export round-trip) **before** using Ignis.
- Step 3: only the imported copy is ever synced into an Ignis session.
- Deleting or replacing the original requires an explicit instruction from the owner and a verified, off-site backup (`worker-protocol.md` §8.3).

---

## 6. Authentication gateway (proposed)

Ignis has no login, so the gate must be external.

**Local mode:** Ignis listens on `127.0.0.1` only. No gateway is needed because nothing is reachable from outside the machine. The sync agent authenticates to the API with the sync token.

**Codespaces mode (needs spike I2):**

1. The Ignis container is not published publicly. A reverse proxy (e.g. Caddy, per the Ignis examples) is the only exposed port.
2. Browser flow: the Offorodo frontend calls `POST /ignis/sessions/:id/launch` → API returns a one-time `launch_url` (`https://<codespace-host>/__launch?t=<token>`, TTL 60 s, single-use).
3. The proxy validates the token by calling `GET /api/v1/ignis/forward-auth` with a gateway secret, then sets a host-only `Secure; HttpOnly; SameSite=Lax` cookie bound to the session id.
4. All further requests (including WebSocket upgrades) are forwarded only if the cookie validates (re-check at most every 60 s to protect the Worker's request budget).
5. Stop/expiry revokes the cookie and the sync token.

Alternatives to evaluate in the spike: Codespaces port visibility restricted to the owner's GitHub login (unverified here), Caddy Basic Auth (documented by Ignis) as a stopgap, Tailscale (card not required, account needed, unverified), Cloudflare Access (unverified whether free signup needs a card).

**Why not proxy Ignis through the Cloudflare Worker?** Loading Obsidian in a browser means many static-asset requests plus a WebSocket; all would count against the Worker's 100,000 requests/day and 10 ms CPU limit. Use the Worker only for the *token check*.

Never expose the Ignis port directly, and never put worker credentials, Telegram secrets or session tokens on the Ignis host.

---

## 7. Security notes

- Sync tokens: scoped to one vault, short TTL (≤ 4 h), revocable, not usable for any user route.
- Launch tokens: one-time, 60 s TTL.
- The Ignis host holds vault plaintext; treat the host as trusted for that vault only while the session lasts. Wipe the vault directory on stop (local mode: owner choice).
- Ignis plugin-secret plaintext limitation (section 1) means Obsidian plugins that store credentials should not be used inside this setup without the owner accepting that risk.
- Audit events: session started/stopped, launch token issued, sync token created/revoked, conflicts created.
- Rate limits: launch and sync token creation limited per user per hour.

---

## 8. Risks and unknowns

| ID | Risk / unknown |
|---|---|
| I-R1 | Upstream project risk: Ignis is v0.9.x and its docs describe a "work in progress" plugin system; storage and auth behaviour may change. |
| I-R2 | Sync correctness: two writers (Obsidian plugins plus the agent) on one directory; partial writes while files are being saved. |
| I-R3 | Plugins that write frequently (e.g. workspace files, auto-save plugins) can burn the D1 write budget through the sync path. Needs rate shaping: coalesce per path, minimum push interval per file (e.g. 10 s). |
| I-R4 | Obsidian licensing: read (section 1a). Open point: whether Ignis's shim counts as modifying the Software (clause ii). Single-owner use only. |
| I-R5 | Codespaces behaviour (idle stop, port forwarding auth, quota) not verified in this research beyond billing figures. |
| I-R6 | Large vaults and `inotify` limits on small machines. |

---

## 9. Spikes and acceptance tests

| ID | Spike | Pass criteria |
|---|---|---|
| I1 | Run Ignis locally in Docker against a **copy** of a vault; open it in a browser on `localhost`. | Vault loads; edits write to disk. |
| I2 | Codespaces: forward the Ignis port with owner-only visibility; check WebSocket works and what authentication the forwarded URL enforces. | Documented behaviour; secure context available. |
| I3 | Prototype sync agent hydrate + push on a 1,000-file test vault. | All files byte-identical (SHA-256) after hydrate; edits appear in the API with correct revisions. |
| I4 | Conflict test: edit same note in Ignis and the web editor concurrently. | No data lost; conflict copy created; no silent overwrite. |
| I5 | Write-budget test: heavy typing in Ignis with a plugin that auto-saves. | Rows written per hour measured; agent coalescing keeps it under an agreed budget. |
| I6 | Crash test: kill the host mid-session. | At most the last debounce window of edits lost; API state consistent; no half-written file in the API. |
| I7 | Round-trip: import a vault → hydrate → no edits → push → export. | Export byte-identical to the original import archive contents. |

No Ignis feature may be advertised in the UI as available until I1–I7 pass. **Status (2026-12-21): none of I1–I7 has been run.**

---

## 10. Explicit non-claims

- Ignis does **not** currently support Telegram storage, and nothing here implements that.
- No Ignis session code exists; the `/ignis/*` API routes are reserved and return `501`.
- No hosting option has been tested. All hosting statements come from documentation or third-party pages and are marked accordingly.
- The reverse-proxy and forward-auth design is a proposal that has not been built.
