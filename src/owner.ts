/** Owner-only account, activity, trash, search and overview routes. */
import { infrastructure, forgetUsage } from "./infra";
import { recoveryRoutes } from "./recovery";
import { NAMES, credentialStatus, saveCredential, withCredentials, type Name } from "./credentials";
import { accountRoutes } from "./accounts";
import { operationRoutes } from "./operations";
import { auditTrail, guard, hit, rotateKey } from "./security";
import { revokeGuestPasses } from "./guest";
import { bodyJson, currentSession, error, id, json, passwordHash, requireMutation, sha256, toB64, verifyPassword, type Env } from "./index";

type Session = NonNullable<Awaited<ReturnType<typeof currentSession>>>;
type Row = Record<string, unknown>;

const noContent = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
const now = () => new Date().toISOString();
const OWNED_NOTE = "f.kind='file' AND lower(f.name) LIKE '%.md' AND v.user_id=? AND v.deleted_at IS NULL";

export async function recordActivity(env: Env, userId: string, action: string, type: string | null = null, resourceId: string | null = null) {
  try {
    await env.DB.prepare("INSERT INTO audit_events (id,user_id,action,resource_type,resource_id) VALUES (?,?,?,?,?)")
      .bind(id("evt"), userId, action, type, resourceId).run();
  } catch { /* activity logging must never fail the request */ }
}

async function all(env: Env, sql: string, ...values: unknown[]) {
  return (await env.DB.prepare(sql).bind(...values).all<Row>()).results;
}

async function changePassword(request: Request, env: Env, session: Session) {
  if (!env.PASSWORD_PEPPER || env.PASSWORD_PEPPER.length < 32) return error("server_not_configured", "Authentication is not configured.", 503);
  const body = await bodyJson(request);
  const current = typeof body?.current_password === "string" ? body.current_password : "";
  const next = typeof body?.new_password === "string" ? body.new_password : "";
  if (!current || current.length > 1024 || next.length < 14 || next.length > 1024) return error("validation_failed", "The new password needs at least 14 characters.", 422);

  const key = await sha256(`password:${session.user_id}`);
  const attempt = await env.DB.prepare("SELECT failures, locked_until FROM login_attempts WHERE key=?").bind(key).first<{ failures: number; locked_until: string | null }>();
  if (attempt?.locked_until && attempt.locked_until > now()) return error("rate_limited", "Too many attempts. Try again later.", 429, { "retry-after": "60" });
  const user = await env.DB.prepare("SELECT password_hash FROM users WHERE id=?").bind(session.user_id).first<{ password_hash: string | null }>();
  if (await hit(env, `password:${session.user_id}`, 15 * 60_000) > 10) return error("rate_limited", "Too many attempts. Try again later.", 429, { "retry-after": "60" });
  if (!await verifyPassword(current, user?.password_hash ?? null, env.PASSWORD_PEPPER)) {
    const failures = (attempt?.failures ?? 0) + 1;
    await env.DB.prepare(`INSERT INTO login_attempts (key,failures,window_started_at,locked_until) VALUES (?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET failures=excluded.failures, locked_until=excluded.locked_until`)
      .bind(key, failures, now(), failures >= 5 ? new Date(Date.now() + 15 * 60_000).toISOString() : null).run();
    return error("invalid_credentials", "The current password is incorrect.", 403);
  }

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = `pbkdf2_sha256$100000$${toB64(salt)}$${await passwordHash(next, salt, env.PASSWORD_PEPPER)}`;
  // Together, so a new password can never leave a temporary one working.
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash=?, updated_at=? WHERE id=?").bind(hash, now(), session.user_id),
    ...revokeGuestPasses(env, session.user_id),
  ]);
  await env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE user_id=? AND id<>? AND revoked_at IS NULL").bind(now(), session.user_id, session.id).run();
  await env.DB.prepare("DELETE FROM login_attempts WHERE key=?").bind(key).run();
  // A reset link asked for before this change must not work after it.
  await env.DB.prepare("DELETE FROM password_resets WHERE user_id=?").bind(session.user_id).run();
  await recordActivity(env, session.user_id, "password.changed");
  return noContent();
}

async function trash(env: Env, userId: string) {
  const simple = (type: string, table: string) =>
    `SELECT '${type}' AS type, id, title, deleted_at FROM ${table} WHERE user_id=? AND deleted_at IS NOT NULL`;
  return all(env, `${simple("project", "projects")} UNION ALL ${simple("bookmark", "bookmarks")} UNION ALL ${simple("collection", "collections")}
    UNION ALL SELECT 'note' AS type, f.id, f.name AS title, f.deleted_at FROM files f JOIN vaults v ON v.id=f.vault_id
      WHERE ${OWNED_NOTE} AND f.deleted_at IS NOT NULL
    ORDER BY deleted_at DESC LIMIT 200`, userId, userId, userId, userId);
}

async function restore(env: Env, session: Session, type: string, itemId: string) {
  let changes = 0;
  if (type === "note") {
    try {
      const result = await env.DB.prepare(`UPDATE files SET path=COALESCE(trashed_path,path), trashed_path=NULL, deleted_at=NULL, updated_at=?
        WHERE id=? AND deleted_at IS NOT NULL AND kind='file' AND vault_id IN (SELECT id FROM vaults WHERE user_id=? AND deleted_at IS NULL)`)
        .bind(now(), itemId, session.user_id).run();
      changes = result.meta.changes;
    } catch { return error("conflict", "A note with that title already exists. Rename it first.", 409); }
  } else {
    const table = { project: "projects", bookmark: "bookmarks", collection: "collections" }[type];
    if (!table) return error("not_found", "Item not found.", 404);
    const result = await env.DB.prepare(`UPDATE ${table} SET deleted_at=NULL, updated_at=? WHERE id=? AND user_id=? AND deleted_at IS NOT NULL`)
      .bind(now(), itemId, session.user_id).run();
    changes = result.meta.changes;
  }
  if (!changes) return error("not_found", "Item not found.", 404);
  await recordActivity(env, session.user_id, "item.restored", type, itemId);
  return noContent();
}

async function clearTrash(env: Env, session: Session) {
  const summary = await env.DB.prepare(`
    SELECT
      (SELECT COUNT(*) FROM projects WHERE user_id=? AND deleted_at IS NOT NULL) +
      (SELECT COUNT(*) FROM bookmarks WHERE user_id=? AND deleted_at IS NOT NULL) +
      (SELECT COUNT(*) FROM collections WHERE user_id=? AND deleted_at IS NOT NULL) +
      (SELECT COUNT(*) FROM files f JOIN vaults v ON v.id=f.vault_id WHERE v.user_id=? AND v.deleted_at IS NULL AND f.deleted_at IS NOT NULL AND f.kind='file' AND lower(f.name) LIKE '%.md') AS count,
      (SELECT COALESCE(SUM(length(title)+length(description)+length(url)+length(coalesce(repository_url,''))+length(coalesce(preview_url,''))+length(category)+length(tags_json)),0) FROM projects WHERE user_id=? AND deleted_at IS NOT NULL) +
      (SELECT COALESCE(SUM(length(title)+length(url)+length(coalesce(description,''))+length(tags_json)),0) FROM bookmarks WHERE user_id=? AND deleted_at IS NOT NULL) +
      (SELECT COALESCE(SUM(length(title)+length(description)),0) FROM collections WHERE user_id=? AND deleted_at IS NOT NULL) +
      (SELECT COALESCE(SUM(f.size_bytes),0) FROM files f JOIN vaults v ON v.id=f.vault_id WHERE v.user_id=? AND v.deleted_at IS NULL AND f.deleted_at IS NOT NULL AND f.kind='file' AND lower(f.name) LIKE '%.md') +
      (SELECT COALESCE(SUM(h.size_bytes),0) FROM file_versions h JOIN files f ON f.id=h.file_id JOIN vaults v ON v.id=f.vault_id WHERE v.user_id=? AND v.deleted_at IS NULL AND f.deleted_at IS NOT NULL AND f.kind='file' AND lower(f.name) LIKE '%.md') AS bytes
  `).bind(session.user_id,session.user_id,session.user_id,session.user_id,session.user_id,session.user_id,session.user_id,session.user_id,session.user_id).first<{count:number;bytes:number}>();
  const count = summary?.count ?? 0;
  const bytes = summary?.bytes ?? 0;
  if (!count) return json({ data: { count: 0, bytes: 0 } });
  await env.DB.batch([
    // collection_items has no foreign key to its items, so remove the links first.
    env.DB.prepare(`DELETE FROM collection_items WHERE
      (item_type='project' AND item_id IN (SELECT id FROM projects WHERE user_id=? AND deleted_at IS NOT NULL))
      OR (item_type='bookmark' AND item_id IN (SELECT id FROM bookmarks WHERE user_id=? AND deleted_at IS NOT NULL))
      OR (item_type='note' AND item_id IN (SELECT f.id FROM files f JOIN vaults v ON v.id=f.vault_id WHERE v.user_id=? AND v.deleted_at IS NULL AND f.deleted_at IS NOT NULL AND f.kind='file' AND lower(f.name) LIKE '%.md'))`)
      .bind(session.user_id, session.user_id, session.user_id),
    env.DB.prepare("DELETE FROM projects WHERE user_id=? AND deleted_at IS NOT NULL").bind(session.user_id),
    env.DB.prepare("DELETE FROM bookmarks WHERE user_id=? AND deleted_at IS NOT NULL").bind(session.user_id),
    env.DB.prepare("DELETE FROM collections WHERE user_id=? AND deleted_at IS NOT NULL").bind(session.user_id),
    env.DB.prepare("DELETE FROM files WHERE id IN (SELECT f.id FROM files f JOIN vaults v ON v.id=f.vault_id WHERE v.user_id=? AND v.deleted_at IS NULL AND f.deleted_at IS NOT NULL AND f.kind='file' AND lower(f.name) LIKE '%.md')").bind(session.user_id),
  ]);
  await recordActivity(env, session.user_id, "trash.cleared", "trash", null);
  return json({ data: { count, bytes } });
}

async function search(env: Env, userId: string, query: string) {
  const q = query.trim().toLowerCase().slice(0, 100);
  if (!q) return [];
  return all(env, `
    WITH input(uid,q) AS (SELECT ?,?)
    SELECT * FROM (SELECT 'project' AS type, id, title, url FROM projects WHERE user_id=(SELECT uid FROM input) AND deleted_at IS NULL AND instr(lower(title||' '||description||' '||url||' '||category||' '||tags_json), (SELECT q FROM input))>0 LIMIT 8)
    UNION ALL SELECT * FROM (SELECT 'bookmark', id, title, url FROM bookmarks WHERE kind='bookmark' AND user_id=(SELECT uid FROM input) AND deleted_at IS NULL AND instr(lower(title||' '||coalesce(description,'')||' '||url||' '||tags_json), (SELECT q FROM input))>0 LIMIT 8)
    UNION ALL SELECT * FROM (SELECT 'collection', id, title, NULL FROM collections WHERE user_id=(SELECT uid FROM input) AND deleted_at IS NULL AND instr(lower(title||' '||description), (SELECT q FROM input))>0 LIMIT 8)
    UNION ALL SELECT * FROM (SELECT 'note', f.id, f.name, NULL FROM files f JOIN vaults v ON v.id=f.vault_id WHERE f.kind='file' AND lower(f.name) LIKE '%.md' AND v.user_id=(SELECT uid FROM input) AND v.deleted_at IS NULL AND f.deleted_at IS NULL AND instr(lower(f.name||' '||coalesce(f.content,'')), (SELECT q FROM input))>0 LIMIT 8)`,
    userId, q);
}

async function overview(env: Env, userId: string) {
  const counts = await env.DB.prepare(`WITH input(uid) AS (SELECT ?)
    SELECT
    (SELECT COUNT(*) FROM projects WHERE user_id=(SELECT uid FROM input) AND deleted_at IS NULL) AS projects,
    (SELECT COUNT(*) FROM projects WHERE user_id=(SELECT uid FROM input) AND deleted_at IS NULL AND visibility='public') AS public_projects,
    (SELECT COUNT(*) FROM bookmarks WHERE kind='bookmark' AND user_id=(SELECT uid FROM input) AND deleted_at IS NULL) AS bookmarks,
    (SELECT COUNT(*) FROM collections WHERE user_id=(SELECT uid FROM input) AND deleted_at IS NULL) AS collections,
    (SELECT COUNT(*) FROM files f JOIN vaults v ON v.id=f.vault_id WHERE f.kind='file' AND lower(f.name) LIKE '%.md' AND v.user_id=(SELECT uid FROM input) AND v.deleted_at IS NULL AND f.deleted_at IS NULL) AS notes,
    (SELECT COALESCE(SUM(f.size_bytes),0) FROM files f JOIN vaults v ON v.id=f.vault_id WHERE v.user_id=(SELECT uid FROM input)) AS note_bytes`).bind(userId).first<Row>();
  const recent = await all(env, `
    WITH input(uid) AS (SELECT ?)
    SELECT 'project' AS type, id, title, updated_at FROM projects WHERE user_id=(SELECT uid FROM input) AND deleted_at IS NULL
    UNION ALL SELECT 'bookmark', id, title, updated_at FROM bookmarks WHERE kind='bookmark' AND user_id=(SELECT uid FROM input) AND deleted_at IS NULL
    UNION ALL SELECT 'collection', id, title, updated_at FROM collections WHERE user_id=(SELECT uid FROM input) AND deleted_at IS NULL
    UNION ALL SELECT 'note', f.id, f.name, f.updated_at FROM files f JOIN vaults v ON v.id=f.vault_id WHERE f.kind='file' AND lower(f.name) LIKE '%.md' AND v.user_id=(SELECT uid FROM input) AND v.deleted_at IS NULL AND f.deleted_at IS NULL
    ORDER BY updated_at DESC LIMIT 8`, userId);
  const failed = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='auth.login_failed' AND created_at > ?")
    .bind(new Date(Date.now() - 7 * 86400_000).toISOString()).first<{ n: number }>();
  return { counts, recent, failed_logins_7d: failed?.n ?? 0 };
}

/** Returns null when the path is not one of these routes. */
export async function ownerRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (/^\/api\/v1\/infrastructure(\/|$)/.test(url.pathname)) return guard(request, env, url, (r) => routes(r, env, url));
  return routes(request, env, url);
}

async function routes(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  const recovery = await recoveryRoutes(request, env, url);
  if (recovery) return recovery;
  if (path === "/api/v1/infrastructure/audit" && request.method === "GET") {
    const session = await currentSession(request, env);
    return session?.role === "owner" ? json({ data: await auditTrail(env, session.user_id) }) : error("forbidden", "Only the owner can see this.", 403);
  }
  if (path === "/api/v1/infrastructure/rotate-key" && request.method === "POST") {
    const checked = await requireMutation(request, env);
    if (checked.response) return checked.response;
    if (checked.session.role !== "owner") return error("forbidden", "Only the owner can manage keys.", 403);
    if ((env.SECRETS_KEY?.length ?? 0) < 32) return error("not_configured", "SECRETS_KEY needs at least 32 characters.", 503);
    return rotateKey(env, checked.session.user_id);
  }
  if (path.startsWith("/api/v1/infrastructure/operations") || /^\/api\/v1\/infrastructure\/accounts\/\w+\/actions$/.test(path)) return operationRoutes(request, env, url);
  if (path.startsWith("/api/v1/infrastructure/accounts")) return accountRoutes(request, env, url);
  const sessionMatch = path.match(/^\/api\/v1\/auth\/sessions\/([^/]+)$/);
  const restoreMatch = path.match(/^\/api\/v1\/trash\/([^/]+)\/([^/]+)\/restore$/);
  const reads = ["/api/v1/auth/sessions", "/api/v1/activity", "/api/v1/trash", "/api/v1/search", "/api/v1/overview", "/api/v1/infrastructure", "/api/v1/infrastructure/credentials"];

  if (request.method === "POST" && path === "/api/v1/infrastructure/credentials") {
    const checked = await requireMutation(request, env);
    if (checked.response) return checked.response;
    if (checked.session.role !== "owner") return error("forbidden", "Only the owner can manage keys.", 403);
    if ((env.SECRETS_KEY?.length ?? 0) < 32) return error("not_configured", "Set SECRETS_KEY (32 characters or more) on the API Worker first.", 503);
    const body = await bodyJson(request);
    const name = body?.name as Name, value = typeof body?.value === "string" ? body.value.trim() : null;
    if (!NAMES.includes(name) || value === null || value.length > 512 || /[^\x21-\x7e]/.test(value)) return error("validation_failed", "That key is not valid.", 422);
    await saveCredential(env, checked.session.user_id, name, value);
    forgetUsage();
    await recordActivity(env, checked.session.user_id, value ? "credential.saved" : "credential.removed", "credential", name);
    return json({ data: await credentialStatus(env, checked.session.user_id) });
  }

  if (request.method === "GET" && reads.includes(path)) {
    const session = await currentSession(request, env);
    if (!session) return error("unauthenticated", "Sign in to continue.", 401);
    if (path === "/api/v1/auth/sessions") {
      const rows = await all(env, "SELECT id,created_at,expires_at FROM sessions WHERE user_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 50", session.user_id, now());
      return json({ data: rows.map((row) => ({ ...row, current: row.id === session.id })) });
    }
    if (path === "/api/v1/activity") {
      // Failed logins have no user_id; this is a single-owner deployment.
      return json({ data: await all(env, "SELECT id,action,resource_type,resource_id,created_at FROM audit_events WHERE user_id=? OR (user_id IS NULL AND action='auth.login_failed' AND ?='owner') ORDER BY created_at DESC LIMIT 50", session.user_id, session.role) });
    }
    if (path === "/api/v1/trash") return json({ data: await trash(env, session.user_id) });
    if (path === "/api/v1/search") return json({ data: await search(env, session.user_id, url.searchParams.get("q") ?? "") });
    if (path === "/api/v1/infrastructure/credentials") {
      if (session.role !== "owner") return error("forbidden", "Only the owner can manage keys.", 403);
      return json({ data: await credentialStatus(env, session.user_id) });
    }
    if (path === "/api/v1/infrastructure") {
      const range = url.searchParams.get("range");
      return json({ data: await infrastructure(await withCredentials(env, session.user_id), range === "7d" || range === "30d" ? range : "24h", url.searchParams.get("refresh") === "1") });
    }
    return json({ data: await overview(env, session.user_id) });
  }

  const isPassword = path === "/api/v1/auth/password" && request.method === "POST";
  const isClearTrash = path === "/api/v1/trash" && request.method === "DELETE";
  const isRevoke = sessionMatch && request.method === "DELETE";
  const isRestore = restoreMatch && request.method === "POST";
  if (!isPassword && !isRevoke && !isRestore && !isClearTrash) return null;

  const checked = await requireMutation(request, env);
  if (checked.response) return checked.response;
  const session = checked.session;
  if (isPassword) return changePassword(request, env, session);
  if (isClearTrash) return clearTrash(env, session);
  if (isRestore) return restore(env, session, restoreMatch[1], restoreMatch[2]);
  const target = sessionMatch![1];
  if (target === session.id) return error("validation_failed", "Use Sign out to end this session.", 422);
  const result = await env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL").bind(now(), target, session.user_id).run();
  if (!result.meta.changes) return error("not_found", "Session not found.", 404);
  await recordActivity(env, session.user_id, "session.revoked");
  return noContent();
}
