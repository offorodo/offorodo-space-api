# Koofr storage and backups

## Setup
1. Koofr: Preferences, Password, App passwords. Make one for the Worker and one for backups.
2. Worker: `npx wrangler secret put KOOFR_USER` and `npx wrangler secret put KOOFR_APP_PASSWORD`.
3. GitHub, this repository, Settings, Secrets, Actions: `KOOFR_USER`, `KOOFR_APP_PASSWORD`, `BLOB_READ_WRITE_TOKEN`,
   `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (D1 read/export on this account).
4. Deploy the Worker first, then the frontend.

## Library
Owner uploads up to 100 MB go to Koofr when they are over 20 MB or are PDF, EPUB, M4B or archives. Others stay on Blob.
Files live in `Offorodo/library`. The existing Library D1 records remain the source of truth for names, visibility and placement. Do not rename or move files directly in Koofr; the database holds their paths.

## Backups
`Offorodo/backups/{daily,weekly,monthly}` keeps 7, 4 and 6. History: `node scripts/koofr-backup.mjs list`.
A failed run shows in Actions and GitHub emails it. GitHub pauses schedules in a public repository after 60 days without activity.
Each run downloads every Blob file, which counts against Blob transfer.
Library files already in Koofr are not copied again, so they have no second copy. Their database records are backed up.
Not included: sessions, password and PIN hashes, guest passes, recovery codes and connected provider keys. Archives are not encrypted.

## Restore
1. `node scripts/koofr-backup.mjs pull daily/<name> backup.tar.gz`, then `mkdir r && tar -xzf backup.tar.gz -C r`.
2. `node scripts/backup.mjs verify r`
3. Restore into a new, empty database, so production is untouched:
   `npx wrangler d1 create offorodo-restore` then `npx wrangler d1 execute offorodo-restore --remote --file r/d1.sql`
4. Restore both Vercel Blob and Koofr-backed Library originals: `node scripts/backup.mjs restore r --confirm overwrite` (requires both `BLOB_READ_WRITE_TOKEN` and Koofr credentials).
5. Check the new database, then put its id in `wrangler.jsonc` and deploy. This is the step that replaces production.
6. Reset the owner password (`scripts/reset-owner-password.mjs`). Set PIN locks, guest passes and provider keys again.
