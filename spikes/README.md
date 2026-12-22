# Offorodo Space — Spike Kit

**Status (2026-12-21): written and self-tested locally. No live spike has been run.** The environment that produced this kit cannot reach Telegram or Cloudflare. Everything marked "needs you" below is unproven.

| Kit | Spikes | Tested here | Needs you |
|---|---|---|---|
| `s3-telegram/` | S3 (limits, rate, 429, pin/getChat anchor, delete) | Logic only, against an in-memory mock (`node selftest.mjs`) | Run it against a real **private test channel** with a **dedicated test bot**. |
| `worker-spikes/` | S1 (PBKDF2 CPU), S2 (D1 rows), S4 (Worker→Telegram 16 MiB), S5 (download), S6 (streaming SHA-256) | Locally with `wrangler dev --local` (Wrangler 4.176.1) and the mock Telegram | S1, S4, S5, S6 only mean something on the real Workers runtime (needs your approval, below). |

Local runs do **not** enforce Workers' CPU, memory, subrequest or PBKDF2-iteration limits, and local D1 counters are not Cloudflare billing. A pass locally means "the code does what it says".

## Safety rules

- Use a **throwaway Telegram account, bot and private channel** for S3. Do not use the main account (Telegram's Bot Developer Terms allow banning the account and channels).
- Never paste the bot token anywhere except your shell environment. The report file contains no token and only hashed ids.
- Nothing here touches `obs-web`, any vault, or any production resource.
- Remote Cloudflare steps create a temporary Worker and D1 database in your account on the free plan. **Do not run them without deciding to.** The delete commands are included.

## S3 — Telegram (runs on your machine or a Codespace; nothing to deploy)

```bash
cd s3-telegram
node selftest.mjs                      # optional: proves the script logic against the mock
BOT_TOKEN=123:abc CHAT_ID=-100123456789 node spike.mjs --rate=30 --out=s3-report.json
BOT_TOKEN=... CHAT_ID=... node spike.mjs --big --out=s3-report-big.json   # adds 21 MiB and 51 MiB probes (more traffic)
```

It records: 1 KiB / 1 MiB / 16 MiB upload → `getFile` → download → SHA-256 match; reported sizes; message and file id capture (ids hashed in the report); optional size probes; a burst of tiny uploads (achieved msgs/second, any 429 and `retry_after`); pin a manifest message then read it back through `getChat`; delete a fresh message. It deletes everything it created unless you pass `--keep`.

**Not testable by script:** deleting messages older than 48 hours (leave one `--keep` message and retry after two days), and whether a bot can read old channel history.

Pass criteria are in `docs/research-and-platform-limits.md` section 8 (S3).

## S1/S2/S4/S5/S6 — Worker kit

Local (safe, no account needed):

```bash
cd worker-spikes
npm i -D wrangler
npx wrangler d1 migrations apply offorodo-spikes --local
printf 'BOT_TOKEN=x\nCHAT_ID=-1\nTG_API_BASE=http://127.0.0.1:8788\n' > .dev.vars   # points at the mock
npx wrangler dev --local --port 8801
# curl localhost:8801/s2/create ; /s2/edit?id=... ; /s2/list ; /s2/count ; /s1/pbkdf2?iter=100000
```

Real runtime (**needs your approval**; free plan, temporary resources):

```bash
npx wrangler login
npx wrangler d1 create offorodo-spikes          # put the returned id into wrangler.jsonc
npx wrangler d1 migrations apply offorodo-spikes --remote
npx wrangler secret put BOT_TOKEN ; npx wrangler secret put CHAT_ID   # only for S4/S5, and only a test bot
npx wrangler deploy
npx wrangler tail --format json                 # look for CPU time per request in each event (confirm the field name in your Wrangler version)
```

Pass/fail guidance:

- **S1:** call `/s1/pbkdf2?iter=` with 20000, 60000, 100000 and 600000, 20 times each. Pass for an iteration count = no `Error 1102` (CPU exceeded) and no rejection. Record which counts are rejected outright (third-party reports say >100,000 is refused).
- **S2:** run `/s2/create` 100 times, record `total.rows_written` from the response, compare with the Cloudflare dashboard's D1 metrics for the same period.
- **S4/S5/S6:** 20 consecutive 16 MiB runs; hashes must match; no memory or CPU errors.

Clean up when finished:

```bash
npx wrangler delete offorodo-spikes
npx wrangler d1 delete offorodo-spikes
```

Send me the JSON reports and tail output (token redacted) and I will record the results in the docs.