/** One gate in front of every infrastructure route, plus the helpers it shares. */
import { bodyJson, currentSession, error, id, json, requireMutation, sha256, type Env } from "./index";
import { seal, unseal } from "./credentials";

const FRESH_MS = 12 * 3600_000;

/** Counts one use of `key` in a fixed window. Atomic, so parallel requests can't slip past. */
export async function hit(env: Env, key: string, windowMs: number): Promise<number> {
  const now = new Date().toISOString(), since = new Date(Date.now() - windowMs).toISOString();
  const row = await env.DB.prepare(`INSERT INTO login_attempts (key,failures,window_started_at) VALUES (?,1,?)
    ON CONFLICT(key) DO UPDATE SET failures = CASE WHEN window_started_at < ? THEN 1 ELSE failures + 1 END,
      window_started_at = CASE WHEN window_started_at < ? THEN excluded.window_started_at ELSE window_started_at END
    RETURNING failures`).bind(await sha256(key), now, since, since).first<{ failures: number }>();
  return row?.failures ?? 1;
}

export async function audit(env: Env, userId: string | null, action: string, type: string | null, resourceId: string | null, meta: Record<string, unknown> = {}) {
  try {
    await env.DB.prepare("INSERT INTO audit_events (id,user_id,action,resource_type,resource_id,metadata_json) VALUES (?,?,?,?,?,?)")
      .bind(id("evt"), userId, action, type, resourceId, JSON.stringify(meta)).run();
  } catch { /* logging must never fail the request */ }
}

/** Removes any saved key that a provider echoed back in its own words. */
export const redact = (message: string, values: Record<string, string> | null | undefined) =>
  Object.values(values ?? {}).filter((v) => v.length >= 8).reduce((m, v) => m.split(v).join("[redacted]"), message);

/** Changing keys or destroying things needs a recent sign-in, so an old stolen cookie isn't enough. */
export const staleSession = (createdAt: string) => Date.now() - Date.parse(createdAt) > FRESH_MS
  ? error("reauth_required", "For your security, sign out and sign in again before doing this.", 403) : null;

const short = (v: unknown) => typeof v === "string" && /^[\w:.\/-]{1,120}$/.test(v) ? v : undefined;

/** Owner only, rate limited, CSRF checked, and every refused change is logged. */
export async function guard(request: Request, env: Env, url: URL, next: (r: Request) => Promise<Response | null>): Promise<Response | null> {
  const change = request.method !== "GET";
  // Unread copy of the body, parsed only if the change is refused.
  const copy = change ? request.clone() as Request : null;
  const session = await currentSession(request, env);
  const refuse = async (response: Response) => {
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    // Capped, so a flood of bad requests can't fill the database.
    if ((change || response.status === 403) && await hit(env, `denied:${session?.user_id ?? ip}`, 60_000) <= 20) {
      const code = await response.clone().json().then((b: any) => b?.error?.code, () => undefined);
      const body = copy ? await bodyJson(copy) : null;
      await audit(env, session?.user_id ?? null, "infrastructure.request_denied", "infra_request", null, {
        method: request.method, path: url.pathname.slice(0, 120), status: response.status, code,
        account: short(body?.account), resource: short(body?.resource), requested: short(body?.action),
      });
    }
    return response;
  };
  if (!session) return refuse(error("unauthenticated", "Sign in to continue.", 401));
  if (session.role !== "owner") return refuse(error("forbidden", "Only the owner can manage infrastructure.", 403));
  if (await hit(env, `infra:${change ? "write" : "read"}:${session.user_id}`, 60_000) > (change ? 30 : 300)) {
    return refuse(error("rate_limited", "Too many requests. Wait a minute and try again.", 429, { "retry-after": "60" }));
  }
  if (change) {
    const checked = await requireMutation(request, env);
    if (checked.response) return refuse(checked.response);
    if (!url.pathname.startsWith("/api/v1/infrastructure/operations")) {
      const stale = staleSession(session.created_at);
      if (stale) return refuse(stale);
    }
  }
  const response = await next(request);
  return response && change && !response.ok ? refuse(response) : response;
}

export async function auditTrail(env: Env, userId: string) {
  const rows = (await env.DB.prepare(`SELECT id,action,metadata_json,created_at FROM audit_events
    WHERE (user_id=? AND (action LIKE 'infrastructure.%' OR action LIKE 'credential.%' OR action LIKE 'auth.%' OR action LIKE 'password.%' OR action LIKE 'session.%'))
      OR (user_id IS NULL AND action IN ('auth.login_failed','infrastructure.request_denied'))
    ORDER BY created_at DESC LIMIT 200`).bind(userId).all<{ id: string; action: string; metadata_json: string | null; created_at: string }>()).results;
  return rows.map(({ metadata_json, ...r }) => {
    const { username_hash: _, ip_hash: __, ...metadata } = JSON.parse(metadata_json || "{}");
    return { ...r, metadata };
  });
}

/** After changing SECRETS_KEY (old one in SECRETS_KEY_PREVIOUS): encrypt everything again with the new one. */
export async function rotateKey(env: Env, userId: string) {
  let resealed = 0, unreadable = 0;
  for (const [table, idColumn, prefix] of [["infra_accounts", "id", "account:"], ["provider_credentials", "name", ""]]) {
    const rows = (await env.DB.prepare(`SELECT ${idColumn} AS k,iv,ciphertext FROM ${table} WHERE user_id=?`).bind(userId).all<{ k: string; iv: string; ciphertext: string }>()).results;
    for (const row of rows) {
      try {
        const next = await seal(env, userId, prefix + row.k, await unseal(env, userId, prefix + row.k, row.iv, row.ciphertext));
        await env.DB.prepare(`UPDATE ${table} SET iv=?, ciphertext=? WHERE user_id=? AND ${idColumn}=?`).bind(next.iv, next.ciphertext, userId, row.k).run();
        resealed++;
      } catch { unreadable++; }
    }
  }
  await audit(env, userId, "infrastructure.encryption_key_rotated", null, null, { resealed, unreadable });
  return json({ data: { resealed, unreadable } });
}
