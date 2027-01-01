/** Owner-only provider accounts and their live inventory. Keys are write-only and nothing is made up. */
import { seal, unseal, withCredentials } from "./credentials";
import { bodyJson, currentSession, error, id, json, requireMutation, type Env } from "./index";
import { audit, redact } from "./security";
import { freeUsage } from "./freeUsage";
import { ADAPTERS, caller, sync } from "./providers";
import type { Adapter, Resource } from "./providers/types";

const BASE = "/api/v1/infrastructure/accounts";
const MAX_ACCOUNTS = 30, TTL = 5 * 60_000, MIN_REFRESH = 30_000;
type Row = { id: string; provider: string; label: string; iv: string; ciphertext: string; updated_at: string };
type Snapshot = { state: "connected" | "unavailable"; fetched_at: string | null; message: string | null; resources: Resource[]; warnings: string[] };

const rows = async (env: Env, userId: string) =>
  (await env.DB.prepare("SELECT id,provider,label,iv,ciphertext,updated_at FROM infra_accounts WHERE user_id=? ORDER BY provider,label").bind(userId).all<Row>()).results;
const sealName = (accountId: string) => `account:${accountId}`;
async function open(env: Env, userId: string, row: Row): Promise<Record<string, string> | null> {
  if (!env.SECRETS_KEY) return null;
  try { return JSON.parse(await unseal(env, userId, sealName(row.id), row.iv, row.ciphertext)); } catch { return null; }
}

/** The single key per provider that the Usage view already stores, shown as an account so nobody types it twice. */
async function existing(env: Env, userId: string): Promise<{ id: string; provider: string; values: Record<string, string> }[]> {
  const e = await withCredentials(env, userId);
  const found: [string, Record<string, string> | null][] = [
    ["render", e.RENDER_API_KEY ? { token: e.RENDER_API_KEY } : null],
    ["vercel", e.VERCEL_TOKEN ? { token: e.VERCEL_TOKEN, teamId: e.VERCEL_TEAM_ID ?? "" } : null],
    ["cloudflare", e.CF_API_TOKEN && e.CF_ACCOUNT_ID ? { token: e.CF_API_TOKEN, accountId: e.CF_ACCOUNT_ID } : null],
  ];
  return found.flatMap(([provider, values]) => values ? [{ id: `usage_${provider}`, provider, values }] : []);
}

export async function listing(env: Env, userId: string) {
  const saved = await rows(env, userId);
  const opened = await Promise.all(saved.map((r) => open(env, userId, r)));
  const same = (provider: string, values: Record<string, string>) => saved.some((r, i) => r.provider === provider
    && Object.entries(values).every(([k, v]) => (opened[i]?.[k] ?? "") === v));
  return {
    ready: Boolean(env.SECRETS_KEY),
    providers: ADAPTERS.map(({ id, name, help, fields }) => ({ id, name, help, fields })),
    accounts: [
      ...saved.map((r) => ({ id: r.id, provider: r.provider, label: r.label, source: "control_center", updated_at: r.updated_at })),
      ...(await existing(env, userId)).filter((a) => !same(a.provider, a.values))
        .map((a) => ({ id: a.id, provider: a.provider, label: "Usage connection", source: "usage", updated_at: null })),
    ],
  };
}

/** Returns the cleaned values, or null if anything is invalid. */
function clean(adapter: Adapter, input: unknown): Record<string, string> | null {
  if (!input || typeof input !== "object") return null;
  const out: Record<string, string> = {};
  for (const field of adapter.fields) {
    const raw = (input as Record<string, unknown>)[field.name] ?? "";
    if (typeof raw !== "string") return null;
    const value = raw.trim();
    if (value.length > 512 || /[^\x21-\x7e]/.test(value) || (field.required && !value)) return null;
    out[field.name] = value;
  }
  return out;
}

type Saved = { key_version: string; state: Snapshot["state"]; message: string | null; fetched_at: string | null; attempted_at: string; resources: string; warnings: string };
type Opened = { provider: string; values: Record<string, string> | null; version: string };
/** D1 rejects rows near 2 MB. */
const MAX_STORED = 1_800_000;

const hash = async (value: string) => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))));

export async function account(env: Env, userId: string, accountId: string): Promise<Opened | null> {
  if (accountId.startsWith("usage_")) {
    const found = (await existing(env, userId)).find((a) => a.id === accountId);
    return found ? { provider: found.provider, values: found.values, version: await hash(JSON.stringify(found.values)) } : null;
  }
  const row = await env.DB.prepare("SELECT id,provider,label,iv,ciphertext,updated_at FROM infra_accounts WHERE id=? AND user_id=?").bind(accountId, userId).first<Row>();
  return row ? { provider: row.provider, values: await open(env, userId, row), version: await hash(row.ciphertext) } : null;
}

/** The saved inventory, ignored if it was read with a different key. */
export async function load(env: Env, userId: string, accountId: string, version: string): Promise<{ data: Snapshot; attempted: number } | null> {
  const row = await env.DB.prepare("SELECT key_version,state,message,fetched_at,attempted_at,resources,warnings FROM infra_snapshots WHERE user_id=? AND account_id=?").bind(userId, accountId).first<Saved>();
  if (!row || row.key_version !== version) return null;
  return {
    attempted: Date.parse(row.attempted_at),
    data: { state: row.state, message: row.message, fetched_at: row.fetched_at, resources: JSON.parse(row.resources), warnings: JSON.parse(row.warnings) },
  };
}

async function store(env: Env, userId: string, accountId: string, version: string, data: Snapshot, attempted: number) {
  let resources = JSON.stringify(data.resources);
  if (resources.length > MAX_STORED) {
    resources = JSON.stringify(data.resources.map(({ deployments: _, ...r }) => r));
    while (resources.length > MAX_STORED) {
      data.resources = data.resources.slice(0, Math.floor(data.resources.length * 0.8));
      resources = JSON.stringify(data.resources);
      data.warnings = [...new Set([...data.warnings, "This inventory is too large to store in full."])];
    }
  }
  await env.DB.prepare("INSERT INTO infra_snapshots (user_id,account_id,key_version,state,message,fetched_at,attempted_at,resources,warnings) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,account_id) DO UPDATE SET key_version=excluded.key_version, state=excluded.state, message=excluded.message, fetched_at=excluded.fetched_at, attempted_at=excluded.attempted_at, resources=excluded.resources, warnings=excluded.warnings")
    .bind(userId, accountId, version, data.state, data.message, data.fetched_at, new Date(attempted).toISOString(), resources, JSON.stringify(data.warnings)).run();
}

/** Makes the next refresh of this account ask the provider again, including this resource's details. */
export async function markStale(env: Env, userId: string, accountId: string, resourceId: string) {
  const row = await env.DB.prepare("SELECT resources FROM infra_snapshots WHERE user_id=? AND account_id=?").bind(userId, accountId).first<{ resources: string }>();
  if (!row) return;
  const resources = (JSON.parse(row.resources) as Resource[]).map((r) => r.id === resourceId ? { ...r, checkedAt: null } : r);
  await env.DB.prepare("UPDATE infra_snapshots SET attempted_at=?, resources=? WHERE user_id=? AND account_id=?")
    .bind(new Date(0).toISOString(), JSON.stringify(resources), userId, accountId).run();
}

const failed = (message: string): Snapshot => ({ state: "unavailable", fetched_at: null, message, resources: [], warnings: [] });

export async function syncAccount(env: Env, userId: string, accountId: string, mode: "auto" | "refresh" | "full"): Promise<Snapshot | null> {
  const found = await account(env, userId, accountId);
  if (!found) return null;
  const adapter = ADAPTERS.find((a) => a.id === found.provider);
  const saved = await load(env, userId, accountId, found.version);
  if (saved && Date.now() - saved.attempted < (mode === "auto" ? TTL : MIN_REFRESH)) return saved.data;
  const attempted = Date.now();
  let data: Snapshot;
  try {
    // Thrown, so the attempt is recorded and the cron moves on to other accounts.
    if (!adapter) throw new Error("This provider is no longer supported.");
    if (!found.values) throw new Error("The saved key can't be read. Enter it again.");
    data = { state: "connected", fetched_at: new Date().toISOString(), message: null, ...await sync(adapter, found.values, saved?.data.resources, mode === "full") };
  } catch (e) {
    const message = (e as Error).message;
    // Keep the last good answer, with its original time, and mark it old.
    data = saved?.data.fetched_at
      ? { ...saved.data, state: "unavailable", message, resources: saved.data.resources.map((r) => r.sync === "missing" ? r : { ...r, sync: "stale" }) }
      : failed(message);
  }
  data.message = data.message && redact(data.message, found.values);
  data.warnings = data.warnings.map((w) => redact(w, found.values));
  await store(env, userId, accountId, found.version, data, attempted);
  return data;
}

/** CPU and memory for one resource already in the inventory. */
async function metrics(env: Env, userId: string, accountId: string, resourceId: string): Promise<Response> {
  const found = await account(env, userId, accountId);
  const saved = found && await load(env, userId, accountId, found.version);
  const resource = saved?.data.resources.find((r) => r.id === resourceId);
  if (!found?.values || !saved || !resource) return error("not_found", "Resource not found. Refresh the inventory.", 404);
  const adapter = ADAPTERS.find((a) => a.id === found.provider);
  if (!adapter?.metrics || !resource.metricsSupported) return error("validation_failed", "This resource has no CPU or memory readings.", 422);
  if (!resource.metricsAt || Date.now() - Date.parse(resource.metricsAt) > MIN_REFRESH) {
    Object.assign(resource, await adapter.metrics(resource, caller(adapter, found.values).call));
    await store(env, userId, accountId, found.version, saved.data, saved.attempted);
  }
  return json({ data: resource });
}

/** Cron: sync the account that has waited longest. One per run stays inside the request limit. */
export async function syncStalest(env: Env): Promise<string | null> {
  const owners = (await env.DB.prepare("SELECT id FROM users WHERE role='owner'").all<{ id: string }>()).results;
  let next: { userId: string; accountId: string; at: number } | null = null;
  for (const { id: userId } of owners) {
    const [{ accounts }, attempts] = await Promise.all([
      listing(env, userId),
      env.DB.prepare("SELECT account_id,attempted_at FROM infra_snapshots WHERE user_id=?").bind(userId).all<{ account_id: string; attempted_at: string }>(),
    ]);
    const last = new Map(attempts.results.map((r) => [r.account_id, Date.parse(r.attempted_at)]));
    for (const a of accounts) {
      const at = last.get(a.id) ?? 0;
      // A little early, so a run that lands just inside five minutes isn't skipped.
      if (Date.now() - at >= TTL - 10_000 && (!next || at < next.at)) next = { userId, accountId: a.id, at };
    }
  }
  if (!next) return null;
  await syncAccount(env, next.userId, next.accountId, "refresh");
  return next.accountId;
}

export async function accountRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  const match = url.pathname.slice(BASE.length).match(/^(?:\/([A-Za-z0-9_]+)(\/inventory|\/metrics|\/usage)?)?$/);
  if (!match) return null;
  const [, accountId, sub] = match;
  const method = request.method;
  let session;
  if (method === "GET") {
    session = await currentSession(request, env);
    if (!session) return error("unauthenticated", "Sign in to continue.", 401);
  } else {
    const checked = await requireMutation(request, env);
    if (checked.response) return checked.response;
    session = checked.session;
  }
  if (session.role !== "owner") return error("forbidden", "Only the owner can manage infrastructure.", 403);
  const userId = session.user_id;

  if (method === "GET" && !accountId) return json({ data: await listing(env, userId) });
  if (method === "GET" && sub === "/inventory") {
    const mode = url.searchParams.get("full") === "1" ? "full" : url.searchParams.get("refresh") === "1" ? "refresh" : "auto";
    const data = await syncAccount(env, userId, accountId, mode);
    return data ? json({ data }) : error("not_found", "Account not found.", 404);
  }
  if (method === "GET" && sub === "/metrics") return metrics(env, userId, accountId, url.searchParams.get("resource") ?? "");
  if (method === "GET" && sub === "/usage") {
    const found = await account(env, userId, accountId);
    if (!found?.values) return error("not_found", "Account not found or its key can't be read.", 404);
    const saved = await load(env, userId, accountId, found.version);
    const items = await freeUsage(found.provider, found.values, saved?.data.resources ?? []);
    return json({ data: items.map((i) => ({ ...i, note: i.note && redact(i.note, found.values!) })) });
  }
  if (sub) return null;

  if (method === "DELETE" && accountId) {
    const gone = await env.DB.prepare("SELECT provider,label FROM infra_accounts WHERE id=? AND user_id=?").bind(accountId, userId).first<{ provider: string; label: string }>();
    const result = await env.DB.prepare("DELETE FROM infra_accounts WHERE id=? AND user_id=?").bind(accountId, userId).run();
    if (!result.meta.changes) return error("not_found", "Account not found.", 404);
    await env.DB.prepare("DELETE FROM infra_snapshots WHERE user_id=? AND account_id=?").bind(userId, accountId).run();
    await audit(env, userId, "infrastructure.account_removed", "infra_account", accountId, { provider: gone?.provider, account: gone?.label });
    return json({ data: await listing(env, userId) });
  }

  // POST creates; PATCH renames and, when values are sent, replaces the keys.
  if (!((method === "POST" && !accountId) || (method === "PATCH" && accountId))) return null;
  if ((env.SECRETS_KEY?.length ?? 0) < 32) return error("not_configured", "Set SECRETS_KEY (32 characters or more) on the API Worker first.", 503);
  const body = await bodyJson(request);
  const label = typeof body?.label === "string" ? body.label.trim() : "";
  if (!label || label.length > 60) return error("validation_failed", "Enter a name of up to 60 characters.", 422);
  const saved = await rows(env, userId);
  const current = accountId ? saved.find((r) => r.id === accountId) : undefined;
  if (accountId && !current) return error("not_found", "Account not found.", 404);
  if (!accountId && saved.length >= MAX_ACCOUNTS) return error("validation_failed", `You can connect up to ${MAX_ACCOUNTS} accounts.`, 422);
  const provider = current?.provider ?? body?.provider;
  const adapter = ADAPTERS.find((a) => a.id === provider);
  if (!adapter) return error("validation_failed", "Choose a supported provider.", 422);
  if (saved.some((r) => r.id !== accountId && r.provider === adapter.id && r.label === label)) return error("conflict", "You already have an account with that name.", 409);
  const replacing = !current || body?.values !== undefined;
  const values = replacing ? clean(adapter, body?.values) : null;
  if (replacing && !values) return error("validation_failed", "Check the keys and try again.", 422);

  const target = current?.id ?? id("acc");
  const sealed = values ? await seal(env, userId, sealName(target), JSON.stringify(values)) : current!;
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO infra_accounts (id,user_id,provider,label,iv,ciphertext,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label, iv=excluded.iv, ciphertext=excluded.ciphertext, updated_at=excluded.updated_at")
    .bind(target, userId, adapter.id, label, sealed.iv, sealed.ciphertext, now, now).run();
  await audit(env, userId, current ? "infrastructure.account_updated" : "infrastructure.account_added", "infra_account", target, { provider: adapter.id, account: label, keys_replaced: replacing });
  return json({ data: await listing(env, userId) }, current ? 200 : 201);
}
