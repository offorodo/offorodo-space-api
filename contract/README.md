# Contract 1.0.0

`openapi.json` is the authority for every route it lists. Where another document differs, the spec
wins. `x-implemented: true` marks what the API serves today (only `/health` and `/api/v1/status`).
Design routes in `docs/api-contract.md` that are not in the spec are not agreed yet.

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
- The frontend's `Session` type still differs from `SessionResponse`. It changes with authentication.
