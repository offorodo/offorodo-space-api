/** Owner-only provider accounts and their live inventory. Keys are write-only and nothing is made up. */
import { seal, unseal, withCredentials } from "./credentials";
import { bodyJson, currentSession, error, id, json, requireMutation, type Env } from "./index";
import { recordActivity } from "./owner";
import { ADAPTERS, sync } from "./providers";
import type { Adapter, Resource } from "./providers/types";

const BASE = "/api/v1/infrastructure/accounts";
const MAX_ACCOUNTS = 30, TTL = 5 * 60_000, MIN_REFRESH = 30_000;
type Row = { id: string; provider: string; label: string; iv: string; ciphertext: string; updated_at: string };
type Snapshot = { state: "connected" | "unavailable"; fetched_at: string | null; message: string | null; resources: Resource[]; warnings: string[] };
const cache = new Map<string, { at: number; data: Snapshot }>();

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

async function listing(env: Env, userId: string) {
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

async function inventory(env: Env, userId: string, accountId: string, refresh: boolean): Promise<Response> {
  let provider: string, values: Record<string, string> | null, version: string;
  if (accountId.startsWith("usage_")) {
    const found = (await existing(env, userId)).find((a) => a.id === accountId);
    if (!found) return error("not_found", "Account not found.", 404);
    ({ provider, values } = found);
    version = JSON.stringify(values);
  } else {
    const row = await env.DB.prepare("SELECT id,provider,label,iv,ciphertext,updated_at FROM infra_accounts WHERE id=? AND user_id=?").bind(accountId, userId).first<Row>();
    if (!row) return error("not_found", "Account not found.", 404);
    provider = row.provider; values = await open(env, userId, row); version = row.ciphertext;
  }
  const adapter = ADAPTERS.find((a) => a.id === provider);
  const failed = (message: string): Snapshot => ({ state: "unavailable", fetched_at: null, message, resources: [], warnings: [] });
  if (!adapter) return json({ data: failed("This provider is no longer supported.") });
  if (!values) return json({ data: failed("The saved key can't be read. Enter it again.") });
  // The key version keeps other Worker instances from serving data for a replaced key.
  const key = `${userId}:${accountId}:${version}`, hit = cache.get(key);
  if (hit && Date.now() - hit.at < (refresh ? MIN_REFRESH : TTL)) return json({ data: hit.data });
  let data: Snapshot;
  try {
    data = { state: "connected", fetched_at: new Date().toISOString(), message: null, ...await sync(adapter, values) };
  } catch (e) {
    const message = (e as Error).message;
    // Keep the last good answer, with its original time.
    data = hit?.data.fetched_at ? { ...hit.data, state: "unavailable", message } : failed(message);
  }
  cache.set(key, { at: Date.now(), data });
  return json({ data });
}

export async function accountRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  const match = url.pathname.slice(BASE.length).match(/^(?:\/([A-Za-z0-9_]+)(\/inventory)?)?$/);
  if (!match) return null;
  const [, accountId, isInventory] = match;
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
  if (method === "GET" && isInventory) return inventory(env, userId, accountId, url.searchParams.get("refresh") === "1");
  if (isInventory) return null;

  if (method === "DELETE" && accountId) {
    const result = await env.DB.prepare("DELETE FROM infra_accounts WHERE id=? AND user_id=?").bind(accountId, userId).run();
    if (!result.meta.changes) return error("not_found", "Account not found.", 404);
    cache.clear();
    await recordActivity(env, userId, "infrastructure.account_removed", "infra_account", accountId);
    return json({ data: await listing(env, userId) });
  }

  // POST creates; PATCH renames and, when values are sent, replaces the keys.
  if (!((method === "POST" && !accountId) || (method === "PATCH" && accountId))) return null;
  if (!env.SECRETS_KEY) return error("not_configured", "Set SECRETS_KEY on the API Worker first.", 503);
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
  cache.clear();
  await recordActivity(env, userId, current ? "infrastructure.account_updated" : "infrastructure.account_added", "infra_account", target);
  return json({ data: await listing(env, userId) }, current ? 200 : 201);
}
