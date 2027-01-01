# Offorodo Space API

Cloudflare Worker API and D1 metadata store for Offorodo Space.

## Implemented on this branch

- Cookie-based owner login, session lookup, logout and CSRF validation.
- PBKDF2-SHA-256 password verification with a required server-side pepper.
- Login throttling and failed-login audit events.
- User-owned vault listing/creation and basic Markdown note creation/list/detail.
- Private-first project CRUD with per-project private/unlisted/public visibility and a public-only project listing endpoint.
- Private-first bookmark CRUD with categories, tags, visibility and a public-only bookmark listing endpoint.
- Owner-scoped cross-content collections that can contain projects, bookmarks and Markdown notes.
- Real frontend API adapter and a basic notes screen are in the frontend repository's matching feature branch.

Not implemented yet: homepage section curation, full public page publishing, private recipient sharing, gallery management, file-byte storage, Telegram adapter, note editing/deletion, full worker protocol, backups, and production deployment. Project and bookmark management endpoints are implemented, but migrations 0004_projects.sql, 0005_bookmarks_library.sql and 0006_collections.sql must be applied to D1 before those screens can work. Do not describe these as available.

## Local development

Requirements: Node.js 22+ and npm.

```bash
npm install
cp .dev.vars.example .dev.vars
# Set PASSWORD_PEPPER to a random value of at least 32 characters.
npm run dev
```

## D1 setup

Apply migrations in order:

```bash
npx wrangler d1 migrations apply offorodo-space-db --local
```

For production, create the D1 database in your Cloudflare account, set its ID in `wrangler.jsonc`, then apply migrations with `--remote`. No account resources are created automatically.

## Owner bootstrap and secrets

1. Generate a random pepper of at least 32 characters. Use the exact same value for the local bootstrap command and the Worker secret.
2. Set the Worker secret: `npx wrangler secret put PASSWORD_PEPPER`.
3. Set `ALLOWED_ORIGINS` to the exact frontend origin (no wildcard), using Worker vars.
4. Run `PASSWORD_PEPPER='same-secret' node scripts/bootstrap-owner.mjs` locally. The script writes `bootstrap-owner.sql` with mode 0600 and prints its SHA-256.
5. Review the SQL, then explicitly apply it to the intended D1 database. The script never contacts Cloudflare or applies SQL itself.

The bootstrap script requires a 14-character minimum password. Never commit the generated SQL file or pepper.

## Security boundaries

- Session tokens are random and only their SHA-256 hashes are stored.
- Browser state-changing requests require an allowed Origin and matching CSRF token.
- Every vault/note read and write is scoped to the authenticated user.
- File bytes are not stored in D1; external storage remains unimplemented.
- Never commit secrets, session tokens, Telegram credentials, or database credentials.

See [contract/README.md](contract/README.md) and [contract/openapi.json](contract/openapi.json) for the authoritative API contract.

## Owner tools

Signed-in only: `GET /api/v1/overview`, `GET /api/v1/search?q=`, `GET /api/v1/activity`, `GET /api/v1/trash`,
`POST /api/v1/trash/{type}/{id}/restore`, `GET /api/v1/auth/sessions`, `DELETE /api/v1/auth/sessions/{id}`,
`POST /api/v1/auth/password`. State-changing calls need the usual Origin and CSRF headers.

Migration `0008_private_projects.sql` keeps Papyra and TeleFLAC private. Apply it after creating the owner;
on a database with no owner yet it inserts nothing.

## Infrastructure Control Center

Owner-only routes under `/api/v1/infrastructure/accounts` (GET, POST, PATCH `/:id`, DELETE `/:id`, GET `/:id/inventory`). Writes need the usual origin and CSRF checks. Keys are AES-GCM sealed with `SECRETS_KEY` and never returned.

To deploy: `npx wrangler d1 migrations apply offorodo-space-db --remote` (adds `0010_infra_accounts.sql`), then `npx wrangler deploy`. Deploy the Worker before the frontend.

To add a provider, write an `Adapter` in `src/providers/` and list it in `src/providers/index.ts`.

## Operations

`GET /api/v1/infrastructure/accounts/:id/actions?resource=` lists what the provider allows now. `POST /api/v1/infrastructure/operations`
runs one (`account`, `resource`, `action`, `key`, `params`, `confirm`); `GET .../operations` is the log and `GET .../operations/:id`
asks the provider how it is going. Apply `0012_infra_operations.sql` before deploying.

| Resource | Operations |
| --- | --- |
| Render services | suspend, resume, restart, deploy, clear-cache deploy, redeploy, roll back (by type) |
| Render Postgres, Key Value | suspend, resume, restart (Postgres only) |
| Railway services | deploy, redeploy or start, restart, stop, roll back |
| Vercel projects | pause, resume, deploy (GitHub), redeploy, roll back, custom environments (Pro and Enterprise) |
| Cloudflare Pages | deploy, retry, roll back |
| Cloudflare Workers | roll back |

Render and Railway also create and delete environments (names starting "prod", or names that can't be read, can't be deleted here). Anything else is
not offered. States: `succeeded` only when the provider confirms it; `accepted` when the provider takes the request but
reports no result (restarts); `unknown` after a lost answer or 30 minutes without confirmation.

Keys need write access: Cloudflare tokens need Workers Scripts and Pages edit permissions.

## Security

Infrastructure routes are owner only, CSRF checked and rate limited (30 changes and 300 reads a minute). Changing keys and
destructive operations need a sign-in from the last 12 hours. Refused requests and failed logins are audited
(`GET /api/v1/infrastructure/audit`). Keys are AES-GCM encrypted under `SECRETS_KEY` (32+ random characters).

To change `SECRETS_KEY`: set the old value as `SECRETS_KEY_PREVIOUS`, set the new `SECRETS_KEY`, call
`POST /api/v1/infrastructure/rotate-key`, then delete `SECRETS_KEY_PREVIOUS`. Revoking a key here only forgets it; also
revoke it at the provider.

### Deplexo

Connect with an API key from deplexo.com/api-keys: `app:read` to list apps, plus `app:start`, `app:stop` and `app:restart` to control them. CPU and RAM readings are not collected.

## Reader marks and file paths

Apply `0016_reader_marks.sql` before deploying (highlights and saved reading places on notes).

Optional: set the secret `FILE_KEY` here (`npx wrangler secret put FILE_KEY`) and the same value as `FILE_KEY` on the frontend, set on the frontend first. Public replies then never contain a file's storage path except to the frontend server.

## Reading library

Article storage, progress and highlights: see [docs/reading-library.md](docs/reading-library.md).

## Instaparser (optional)

To use Instapaper's article extraction engine for Reading saves, set the Worker secret:

```bash
npx wrangler secret put INSTAPARSER_API_KEY
```

Use an API key from the Instaparser dashboard. The key is used only by the Worker and must never be added to the frontend or browser extension. Without the secret, the existing local Readability extraction path remains active. See [docs/reading-library.md](docs/reading-library.md).
