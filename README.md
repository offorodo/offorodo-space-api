# Offorodo Space API

Private backend for Offorodo Space. This repository contains the Cloudflare Worker API, D1 schema, and migrations.

## Responsibilities

- Serve the versioned API for the Offorodo Space frontend.
- Keep authentication, authorization, and data access centralized.
- Store structured metadata in Cloudflare D1.
- Store file bytes separately (the initial design uses a private Telegram channel adapter; no Telegram credentials are committed here).
- Coordinate long-running import/export jobs with the separate `offorodo-space-worker` repository.

## Current status

This is the initial API foundation. Authentication, Telegram storage, and production resource bindings are intentionally not enabled yet. Do not deploy publicly until authentication and rate limiting are implemented.

## Local development

Requirements: Node.js 22+ and npm.

```bash
npm install
npm run dev
```

The Worker starts locally. The health endpoint is `GET /health`; API routes are under `/api/v1`.

## D1 setup

Create a local D1 database by running:

```bash
npx wrangler d1 migrations apply offorodo-space-db --local
```

For production, create the database in your own Cloudflare account, put its ID in `wrangler.jsonc`, then apply migrations with `--remote`. No Cloudflare account resources are created by this repository commit.

## Security

- Never commit secrets, session tokens, Telegram credentials, or database credentials.
- Use Worker secrets for credentials.
- All user-owned records must be scoped by authenticated user ID in every query.
- Keep file content out of D1; store metadata and opaque storage references only.
See [contract/README.md](contract/README.md) for the authoritative API and worker contract.
