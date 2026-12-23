/** Owner-only provider operations: offered, confirmed, locked, verified and logged. */
import { account, listing, load, markStale, syncAccount } from "./accounts";
import { bodyJson, currentSession, error, id, json, requireMutation, type Env } from "./index";
import { audit, redact, staleSession } from "./security";
import { cloudflareOperator } from "./operations/cloudflare";
import { deplexoOperator } from "./operations/deplexo";
import { client, ProviderError } from "./operations/http";
import { railwayOperator } from "./operations/railway";
import { renderOperator } from "./operations/render";
import type { Operator, Outcome, Ref, Target } from "./operations/types";
import { vercelOperator } from "./operations/vercel";
import { ADAPTERS } from "./providers";

const OPERATORS: Record<string, Operator> = { render: renderOperator, railway: railwayOperator, vercel: vercelOperator, cloudflare: cloudflareOperator, deplexo: deplexoOperator };
const BASE = "/api/v1/infrastructure/operations";
/** How long to wait for a provider to confirm before calling the result unknown. */
const GIVE_UP = 30 * 60_000, SEND_LIMIT = 2 * 60_000, CHECK_EVERY = 3_000;
const UNKNOWN = "Check the provider dashboard before trying again.";

type Row = {
  id: string; user_id: string; account_id: string; account_label: string; provider: string; resource_id: string; project: string | null;
  service: string; environment: string | null; action: string; action_label: string; params: string; ref: string;
  state: "sending" | "pending" | "succeeded" | "accepted" | "failed" | "unknown"; message: string; created_at: string; updated_at: string; checked_at: string | null;
};
const view = ({ user_id: _, ref: __, params, checked_at: ___, ...r }: Row) => ({ ...r, params: JSON.parse(params) as Record<string, string> });
const log = (env: Env, row: Row, result: string) => audit(env, row.user_id, `infrastructure.operation_${result}`, "infra_operation", row.id,
  { provider: row.provider, account: row.account_label, project: row.project, service: row.service, environment: row.environment, operation: row.action, result: row.state });
const read = (env: Env, userId: string, opId: string) => env.DB.prepare("SELECT * FROM infra_operations WHERE id=? AND user_id=?").bind(opId, userId).first<Row>();

/** The resource as saved for this account, with that account's own key. */
async function target(env: Env, userId: string, accountId: string, resourceId: string) {
  const found = await account(env, userId, accountId);
  if (!found?.values) return null;
  const resource = (await load(env, userId, accountId, found.version))?.data.resources.find((r) => r.id === resourceId);
  const adapter = ADAPTERS.find((a) => a.id === found.provider);
  if (!resource || resource.sync === "missing" || !adapter || !OPERATORS[found.provider]) return null;
  const label = (await listing(env, userId)).accounts.find((a) => a.id === accountId)?.label ?? accountId;
  return { provider: found.provider, label, target: { resource, values: found.values } as Target, operator: OPERATORS[found.provider], api: client(found.values[adapter.tokenField]) };
}

async function save(env: Env, row: Row, outcome: { state: Row["state"]; message: string }, ref?: Ref) {
  const now = new Date().toISOString();
  Object.assign(row, { state: outcome.state, message: outcome.message.slice(0, 300), updated_at: now, checked_at: now, ref: ref ? JSON.stringify(ref) : row.ref });
  // Only a running operation can change, so two readers can't finish it twice.
  const result = await env.DB.prepare("UPDATE infra_operations SET state=?, message=?, ref=?, updated_at=?, checked_at=? WHERE id=? AND state IN ('sending','pending')")
    .bind(row.state, row.message, row.ref, now, now, row.id).run();
  if (!result.meta.changes || row.state === "sending" || row.state === "pending") return;
  await log(env, row, row.state);
  // The next inventory read has to ask the provider again.
  await markStale(env, row.user_id, row.account_id, row.resource_id);
}

/** Asks the provider how a running operation is going. */
async function advance(env: Env, row: Row): Promise<Row> {
  const age = Date.now() - Date.parse(row.created_at);
  if (row.state === "sending") {
    if (age > SEND_LIMIT) await save(env, row, { state: "unknown", message: `The request was interrupted. ${UNKNOWN}` });
    return row;
  }
  if (row.state !== "pending" || (row.checked_at && Date.now() - Date.parse(row.checked_at) < CHECK_EVERY)) return row;
  const t = await target(env, row.user_id, row.account_id, row.resource_id);
  let outcome: Outcome | { state: "unknown"; message: string };
  if (!t) outcome = { state: "unknown", message: `The account or resource is no longer available here. ${UNKNOWN}` };
  else {
    try { outcome = await t.operator.check(t.target, t.api, row.action, JSON.parse(row.ref)); }
    // Failing to read the status says nothing about the operation itself.
    catch (e) { outcome = { state: "pending", message: `Couldn't check yet. ${(e as Error).message}` }; }
  }
  if (outcome.state === "pending" && age > GIVE_UP) outcome = { state: "unknown", message: `The provider hasn't confirmed this after 30 minutes. ${UNKNOWN}` };
  await save(env, row, { ...outcome, message: redact(outcome.message, t?.target.values) });
  return row;
}

/** Cron: finish off operations nobody is watching. */
export async function advanceOperations(env: Env) {
  const rows = (await env.DB.prepare("SELECT * FROM infra_operations WHERE state IN ('sending','pending') ORDER BY checked_at LIMIT 3").bind().all<Row>()).results;
  for (const row of rows) await advance(env, row);
  return rows.length;
}

async function start(env: Env, userId: string, signedInAt: string, body: Record<string, unknown> | null): Promise<Response> {
  const text = (k: string) => typeof body?.[k] === "string" ? body[k] as string : "";
  const accountId = text("account"), resourceId = text("resource"), actionId = text("action"), key = text("key");
  if (!accountId || !resourceId || !actionId || !/^[\w-]{8,64}$/.test(key)) return error("validation_failed", "The request is incomplete.", 422);
  const repeat = await env.DB.prepare("SELECT * FROM infra_operations WHERE user_id=? AND request_key=?").bind(userId, key).first<Row>();
  if (repeat) return json({ data: view(repeat) });

  const t = await target(env, userId, accountId, resourceId);
  if (!t) return error("not_found", "Resource not found on that account. Refresh the inventory.", 404);
  const { resource } = t.target;
  let offered;
  try { offered = await t.operator.capabilities(t.target, t.api); }
  catch (e) { return error("provider_error", redact((e as Error).message, t.target.values), 502); }
  const action = offered.actions.find((a) => a.id === actionId);
  if (!action) return error("unavailable", "The provider doesn't allow that for this resource right now.", 409);

  const given = body?.params && typeof body.params === "object" ? body.params as Record<string, unknown> : {};
  const params: Record<string, string> = {};
  for (const p of action.params ?? []) {
    const value = typeof given[p.name] === "string" ? (given[p.name] as string).trim() : "";
    const valid = p.options ? p.options.some((o) => o.value === value) : /^[A-Za-z0-9][A-Za-z0-9 _-]{0,49}$/.test(value);
    if (!valid) return error("validation_failed", `Check "${p.label}".`, 422);
    params[p.name] = value;
  }
  const stale = action.risk === "destructive" && staleSession(signedInAt);
  if (stale) return stale;
  // Deleting an environment is confirmed with its own name, everything else destructive with the service's.
  const phrase = actionId === "env.delete" ? resource.environment : resource.name;
  if (action.risk === "destructive" && body?.confirm !== phrase) return error("confirmation_required", `Type ${phrase} to confirm.`, 422);

  const now = new Date().toISOString();
  const chosen = action.params?.[0]?.options?.find((o) => o.value === params[action.params![0].name])?.label ?? Object.values(params)[0];
  const row: Row = {
    id: id("op"), user_id: userId, account_id: accountId, account_label: t.label, provider: t.provider, resource_id: resourceId,
    project: resource.project, service: resource.name, environment: (actionId === "env.remove" ? chosen : resource.environment) ?? null, action: actionId,
    action_label: action.label, params: JSON.stringify(chosen ? { choice: chosen } : {}), ref: "{}",
    state: "sending", message: "Sending to the provider.", created_at: now, updated_at: now, checked_at: null,
  };
  // Release locks left by requests that died, then take the lock. The unique index makes this atomic.
  await env.DB.prepare("UPDATE infra_operations SET state='unknown', message=?, updated_at=? WHERE user_id=? AND state='sending' AND created_at<?")
    .bind(`The request was interrupted. ${UNKNOWN}`, now, userId, new Date(Date.now() - SEND_LIMIT).toISOString()).run();
  try {
    await env.DB.prepare("INSERT INTO infra_operations (id,user_id,request_key,account_id,account_label,provider,resource_id,project,service,environment,action,action_label,params,ref,state,message,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(row.id, userId, key, accountId, row.account_label, row.provider, resourceId, row.project, row.service, row.environment, actionId, row.action_label, row.params, row.ref, row.state, row.message, now, now).run();
  } catch (e) {
    if (!/unique/i.test((e as Error).message)) throw e;
    // The same request arriving twice at once gets the one operation back, not an error.
    const twin = await env.DB.prepare("SELECT * FROM infra_operations WHERE user_id=? AND request_key=?").bind(userId, key).first<Row>();
    if (twin) return json({ data: view(twin) });
    return error("conflict", "Another operation is still running on this resource.", 409);
  }
  await log(env, row, "started");

  try {
    const sent = await t.operator.run(t.target, t.api, actionId, params);
    const first = sent.outcome ?? { state: "pending" as const, message: "The provider accepted the request. Waiting for confirmation." };
    await save(env, row, { ...first, message: redact(first.message, t.target.values) }, sent.ref);
  } catch (e) {
    const uncertain = e instanceof ProviderError && e.uncertain;
    const message = redact((e as Error).message, t.target.values);
    await save(env, row, !uncertain ? { state: "failed", message }
      : t.operator.checkable?.(actionId) ? { state: "pending", message: `${message} Checking whether it took effect.` }
      : { state: "unknown", message: `${message} It may or may not have happened. ${UNKNOWN}` });
  }
  return json({ data: view(row) }, 201);
}

export async function operationRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  const actions = url.pathname.match(/^\/api\/v1\/infrastructure\/accounts\/([A-Za-z0-9_]+)\/actions$/);
  const match = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length).match(/^(?:\/([A-Za-z0-9_]+))?$/) : null;
  if (!actions && !match) return null;
  const method = request.method;
  let session;
  if (method === "GET") {
    session = await currentSession(request, env);
    if (!session) return error("unauthenticated", "Sign in to continue.", 401);
  } else if (method === "POST" && match && !match[1]) {
    const checked = await requireMutation(request, env);
    if (checked.response) return checked.response;
    session = checked.session;
  } else return null;
  if (session.role !== "owner") return error("forbidden", "Only the owner can manage infrastructure.", 403);
  const userId = session.user_id;

  if (method === "POST") return start(env, userId, session.created_at, await bodyJson(request));
  if (actions) {
    const resourceId = url.searchParams.get("resource") ?? "";
    let t = await target(env, userId, actions[1], resourceId);
    if (!t) {
      await syncAccount(env, userId, actions[1], "refresh");
      t = await target(env, userId, actions[1], resourceId);
    }
    if (!t) return error("not_found", "Resource not found on that account. Refresh the inventory.", 404);
    const { resource } = t.target;
    try {
      return json({ data: {
        target: { provider: t.provider, account: t.label, workspace: resource.workspace ?? null, project: resource.project, service: resource.name, environment: resource.environment ?? null },
        ...await t.operator.capabilities(t.target, t.api),
      } });
    } catch (e) { return error("provider_error", redact((e as Error).message, t.target.values), 502); }
  }
  if (match![1]) {
    const row = await read(env, userId, match![1]);
    return row ? json({ data: view(await advance(env, row)) }) : error("not_found", "Operation not found.", 404);
  }
  const rows = (await env.DB.prepare("SELECT * FROM infra_operations WHERE user_id=? ORDER BY created_at DESC LIMIT 100").bind(userId).all<Row>()).results;
  return json({ data: rows.map(view) });
}
