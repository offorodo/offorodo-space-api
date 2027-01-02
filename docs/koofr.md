# Koofr storage and backups

## Credentials and setup

Create a Koofr app password for the Worker and a separate app password for GitHub Actions.

Worker secrets (Cloudflare):
- `KOOFR_USER`: Koofr account email.
- `KOOFR_APP_PASSWORD`: Koofr WebDAV app password.
- `GITHUB_ACTIONS_TOKEN`: fine-grained token scoped to this repository with Actions read/write permission. The Worker uses it only to list workflow runs and dispatch backup/restore workflows.

GitHub Actions needs no infrastructure secrets. The backup and restore workflows on `main` identify themselves with GitHub OIDC, and the Worker performs the Cloudflare, Blob and Koofr operations with its own secrets: `KOOFR_USER`, `KOOFR_APP_PASSWORD`, `CF_ACCOUNT_ID`, `CF_API_TOKEN` (D1 edit permission) and `BLOB_READ_WRITE_TOKEN`.

Set Worker values with `npx wrangler secret put <NAME>`. Deploy the Worker only after reviewing and merging the change.

The restore workflow runs the scripts from `main`; it treats the archive as data and never executes code from it. Cloudflare caps a request body at 100 MB on the free plan, so larger files are uploaded in parts: Koofr parts are staged in `Offorodo/tmp` and joined by the Worker, and Blob restores use multipart upload. The limit is 40 parts (about 3.5 GB) per Koofr file. A failed run can leave parts in `Offorodo/tmp`, which is safe to empty when no workflow is running.

## Existing Library storage

The existing Library UI and D1 metadata remain authoritative. Owner uploads over 20 MB and supported document/archive types (PDF, EPUB, M4B and archives) are routed to Koofr; other files remain in private Vercel Blob. Koofr originals live under `Offorodo/library`. Library API operations keep provider paths server-side; credentials never reach the browser.

Do not rename or move objects directly in `Offorodo/library` or Blob: the Library database stores their paths. The Settings storage panel reports the per-provider Library file counts and sizes. Koofr quota is shown only when the WebDAV server returns quota properties.

## Drive

The Library page's Drive is a live view of `Offorodo/Drive` in Koofr: Koofr is the only record, so anything added, renamed or moved over WebDAV appears there. Every new upload from the Library goes here. Connect a WebDAV client to `https://app.koofr.net/dav/Koofr/Offorodo/Drive` with the Koofr account email and a Koofr app password.

Deleting in the Drive moves the item to `Offorodo/Trash`. Deleting over WebDAV skips that. Adding a Drive file to the homepage copies it into `Offorodo/library`, so later changes in the Drive do not affect the published copy. Only the owner can use the Drive. Uploads over 90 MB are sent in 50 MB parts, up to 1 GB.

Drive files are **not** included in the backup archives.

## Automated backups

The GitHub Actions workflow runs daily. Sunday runs also create a weekly snapshot; the first day of each month also creates a monthly snapshot. Retention is 7 daily, 4 weekly and 6 monthly archives in `Offorodo/backups/{daily,weekly,monthly}`. A manual backup can be started from the existing Settings panel or GitHub Actions.

Each archive contains:
- a scrubbed D1 SQL export (schema and non-authentication application records);
- every Vercel Blob object referenced by article records;
- every Koofr-backed Library original;
- a manifest with object paths, sizes and SHA-256 hashes;
- migrations, Worker configuration and the recovery scripts.

The backup job verifies the local database export and every object before archiving. Koofr verifies the uploaded archive against its SHA-256 sidecar before retention cleanup. A failed workflow is visible in Settings and GitHub Actions. GitHub may pause scheduled workflows in an inactive public repository.

Authentication material is deliberately excluded: active sessions, guest sessions/passes, password hashes, recovery codes and stored provider credentials. Backups are not encrypted; access to the Koofr backup folder must be restricted to trusted administrators.

## Restore a selected snapshot

From Settings, choose a listed Koofr archive and type exactly `RESTORE TO NEW DATABASE`. The restore workflow:
1. downloads the selected archive and verifies its SHA-256 sidecar;
2. verifies the D1 export, manifest and all backed-up file hashes;
3. creates a **new, separate D1 database** and imports the snapshot;
4. copies the Blob and Koofr originals under new unique paths, reads each object back and verifies its checksum, and rewrites the recovered D1 references to those new paths.

The restore adds new objects to Blob and Koofr; it does not overwrite existing file objects. The explicit confirmation is still required because the workflow writes to live storage. It does **not** overwrite the currently bound production D1 database or deploy anything. The old objects remain until an administrator chooses to clean them up after cutover. The workflow publishes the new database name and ID as a downloadable recovery artifact.

After reviewing the recovery result, an administrator can decide whether to change the D1 database ID in `wrangler.jsonc`, restore any required authentication setup (owner password, PIN locks, guest passes and provider credentials), and perform a separately authorized deployment. The old production database remains intact until that deliberate cutover.

The scripts reach storage only through the broker, which accepts only the two workflows above. Each archive also contains the scripts for reference, but they cannot run outside GitHub Actions. If the Worker or GitHub is unavailable, download the archive from Koofr, check it against its `.sha256` file, extract it, run `node backup.mjs verify .`, and load `d1.sql` into a new D1 database with `npx wrangler d1 execute <new-database> --remote --file d1.sql`. Files are in `blobs/`, named by the SHA-256 of their original path, which `manifest.json` lists.
