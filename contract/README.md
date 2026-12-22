# Contract 1.0.0

`openapi.json` is the authority for every route it lists. Where another document differs, the spec
wins. `x-implemented: true` marks routes present in the current API handler. It is a code-status
marker, not proof that the route has passed a real D1 integration test or is deployed.

The current handler includes health/status, cookie login/session/logout, vault list/create, and
basic Markdown note list/create/detail. Public publishing, per-item password access, note update/delete,
projects/gallery, file-byte storage, Telegram storage, and `/api/v1/worker/*` remain unimplemented.
Routes described only in `docs/api-contract.md` are design material, not live endpoints.

## Decisions
| Topic | Decision | Why |
|---|---|---|
| Claim | `POST /api/v1/worker/claim` with `worker_id`, `capabilities` | API design |
| Headers | `X-Worker-Protocol: 1`, `X-Worker-Id` | API design |
| Lease token | `X-Lease-Token` header, not the body | Binary and GET routes have no JSON body |
| Job fields | `type`, `params`, `attempt`, `max_attempts` | API design |
| `params` keys | As the worker validates them (see its `HttpApiClient` and handler validators) | Keeps working handlers |
| Envelope | `{ "data": ... }` for JSON success. Exceptions: `/health`, `/api/v1/status`, binary bodies | API design |
| Errors | lower_snake codes, including `lease_lost` and `job_cancelled` | API design |
| Renewal, progress, checkpoint | One `heartbeat` route; checkpoint is `{seq, data}` | API design |
| Cancellation | `cancel_requested` in heartbeat, then `cancel-ack`; later writes get `409 job_cancelled` | Both |
| Completion | `200` accepted; `422 verification_failed` rejected | API design |
| Idempotency | `Idempotency-Key` on release, complete, fail, cancel-ack. The API must replay the first response | Safe retries |
| Success state | `succeeded`; no `claimed` or `retrying` | API design |
| File transfer routes | The worker's job-scoped routes, marked `x-stability: provisional` | They hide the storage provider. Single-request uploads cannot carry large files and will change with the storage work |
| Budget pause | Not part of 1.0.0 | The worker does not handle it |

## Rules
- Adding optional fields or routes raises the minor version. Breaking changes raise the major version
  and the protocol header.
- `fixtures/` are validated by `test/contract.test.ts`. The worker repo keeps a copy of this folder
  in `tests/contract/`.
- The frontend's `Session` type is `SessionResponse.data`.

## Authentication and authorization
- Browser: `__Host-os_session` cookie (`HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`) through the
  frontend's same-origin proxy. State-changing requests need `X-CSRF-Token` and an allowed `Origin`.
- Worker: `Authorization: Bearer <worker credential>`, valid only on `/api/v1/worker/*`.
- The user id comes from the credential, never from the request. A resource owned by someone else
  returns `404`. A worker credential reaches only its owner's jobs, and job routes also need the
  current lease.

## Status codes
`200`, `201` created, `202` cancel accepted, `204` empty body (never parse it). `400` malformed,
`401` not authenticated, `403` CSRF, origin or scope, `404` missing or not yours, `409` `lease_lost`,
`job_cancelled`, `job_state_conflict`, `already_exists`, `idempotency_conflict`, `412`
`revision_conflict`, `413` too large, `422` rejected, `428` `If-Match` missing, `429` with
`Retry-After`, `501` not implemented, `5xx` retryable except `501`.

## Pagination
Lists take `limit` (1 to 200, default 50) and `cursor`, and return
`{ data: [...], page: { limit, next_cursor, has_more } }`. Cursors are opaque.

## Upload and download (provisional)
Binary bodies are `application/octet-stream` with `X-Content-SHA256` on uploads. The receiver checks
the hash. Writing the same path and hash twice is safe. Downloads send `Content-Length`.

## Progress and checkpoints
`Progress` and `Checkpoint` are defined in the spec. Every progress field is optional. A checkpoint
`seq` only increases, and `data` is limited to 64 KiB.
