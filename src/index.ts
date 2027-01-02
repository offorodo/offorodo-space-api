import { readTheme, parseTheme, writeTheme, publicTheme } from "./theme";
import { syncStalest } from "./accounts";
import { advanceOperations } from "./operations";
import { ownerRoutes, recordActivity } from "./owner";
import { forgot, type Context } from "./recovery";
import { hit } from "./security";
import { libraryRoutes } from "./library";
import { driveRoutes } from "./drive";
import { backupRoutes } from "./backups";
import { backupBrokerRoutes } from "./backup-broker";
import { readerRoutes } from "./reader";
import { readingRoutes } from "./reading";
import { purgeBlobs } from "./blob";
import { GUEST_PREFIX, forGuest, guestArea, guestRoutes, parseSections, sectionOfItem } from "./guest";

export interface Env {
  DB: D1Database;
  ALLOWED_ORIGINS?: string;
  PASSWORD_PEPPER?: string;
  /** Emailed password reset: a Resend key and the only address the link is ever sent to. */
  RESEND_API_KEY?: string;
  RECOVERY_EMAIL?: string;
  MAIL_FROM?: string;
  VERCEL_TOKEN?: string; VERCEL_TEAM_ID?: string; VERCEL_PROJECT_ID?: string;
  CF_API_TOKEN?: string; CF_ACCOUNT_ID?: string; CF_SCRIPT_NAME?: string; CF_PLAN?: string;
  RENDER_API_KEY?: string; RENDER_SERVICE_ID?: string;
  INFRA_LIMITS?: string;
  SECRETS_KEY?: string;
  /** Shared with the frontend; when set, only it can read storage paths. */
  FILE_KEY?: string;
  SECRETS_KEY_PREVIOUS?: string;
  /** Secret. Read-write token of the private Blob store that holds article bodies. */
  BLOB_READ_WRITE_TOKEN?: string;
  ARTICLE_STORAGE_LIMIT_BYTES?: string;
  /** Secrets. Koofr account email and an app password for WebDAV. */
  KOOFR_USER?: string;
  KOOFR_APP_PASSWORD?: string;
  /** Fine-grained GitHub token with Actions:write and Actions:read on this repository. */
  GITHUB_ACTIONS_TOKEN?: string;
}

const API_VERSION = "v1";
const SESSION_DAYS = 14;
const PBKDF2_ITERATIONS = 100_000;
const COOKIE = "__Host-os_session";

export function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "strict-transport-security": "max-age=31536000; includeSubDomains",
      "referrer-policy": "no-referrer",
      ...headers,
    },
  });
}
export function error(code: string, message: string, status: number, headers: HeadersInit = {}) {
  return json({ error: { code, message } }, status, headers);
}
function allowedOrigins(env: Env) {
  return (env.ALLOWED_ORIGINS ?? "").split(",").map((v) => v.trim()).filter((v) => Boolean(v) && v !== "*");
}
export function randomToken(bytes = 32): string {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  let binary = "";
  for (const b of data) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function fromB64(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
export function toB64(value: Uint8Array): string {
  let raw = "";
  for (const b of value) raw += String.fromCharCode(b);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
export async function passwordHash(password: string, salt: Uint8Array, pepper: string, iterations = PBKDF2_ITERATIONS): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(`${password}\\0${pepper}`), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return toB64(new Uint8Array(bits));
}
export async function verifyPassword(password: string, encoded: string | null, pepper: string): Promise<boolean> {
  const parts = encoded?.split("$") ?? [];
  const validFormat = parts.length === 4 && parts[0] === "pbkdf2_sha256" && Number(parts[1]) === PBKDF2_ITERATIONS;
  const salt = validFormat ? fromB64(parts[2]) : new Uint8Array(16);
  const expected = validFormat ? fromB64(parts[3]) : new Uint8Array(32);
  const actual = fromB64(await passwordHash(password, salt, pepper));
  let diff = expected.length ^ actual.length;
  for (let i = 0; i < Math.max(expected.length, actual.length); i++) diff |= (expected[i] ?? 0) ^ (actual[i] ?? 0);
  return validFormat && diff === 0;
}
export function cookie(token: string, maxAge: number) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}
function getCookie(request: Request, name: string): string | null {
  const value = request.headers.get("Cookie") ?? "";
  for (const part of value.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=") || null;
  }
  return null;
}
export async function bodyJson(request: Request): Promise<Record<string, unknown> | null> {
  const length = Number(request.headers.get("Content-Length") ?? 0);
  if (length > 1_048_576) return null;
  try {
    // The header can be absent or wrong, so measure what actually arrived.
    const raw = await request.text();
    if (raw.length > 1_048_576) return null;
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}
export async function currentSession(request: Request, env: Env) {
  const token = getCookie(request, COOKIE);
  if (!token) return null;
  if (token.startsWith(GUEST_PREFIX)) return guestSession(env, token);
  const row = await env.DB.prepare(`
    SELECT s.id, s.user_id, s.expires_at, s.created_at, s.csrf_hash, s.csrf_token, u.username, u.role
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?
      AND u.status = 'active'
  `).bind(await sha256(token), new Date().toISOString()).first<{
    id: string; user_id: string; expires_at: string; created_at: string; csrf_hash: string | null; csrf_token: string | null; username: string; role: string;
  }>();
  return row ? { ...row, token, guest: undefined as Guest | undefined } : null;
}
type Guest = { pass_id: string; label: string; sections: string[] };
/** Checked on every request, so cancelling or expiry takes effect at once. */
async function guestSession(env: Env, token: string) {
  const row = await env.DB.prepare(`
    SELECT s.id, s.created_at, s.csrf_hash, s.csrf_token, p.id AS pass_id, p.label, p.sections, p.user_id, p.expires_at
    FROM guest_sessions s JOIN guest_passes p ON p.id = s.pass_id JOIN users u ON u.id = p.user_id
    WHERE s.token_hash = ? AND p.revoked_at IS NULL AND p.expires_at > ? AND u.status = 'active'
  `).bind(await sha256(token), new Date().toISOString()).first<{
    id: string; created_at: string; csrf_hash: string; csrf_token: string; pass_id: string; label: string; sections: string; user_id: string; expires_at: string;
  }>();
  if (!row) return null;
  const { pass_id, label, sections, ...session } = row;
  // user_id is the owner's, so allowed reads and adds use the owner's data. The role is never "owner".
  return { ...session, username: "guest", role: "guest", token, guest: { pass_id, label, sections: parseSections(JSON.parse(sections)) } as Guest | undefined };
}
export async function requireMutation(request: Request, env: Env) {
  const session = await currentSession(request, env);
  if (!session) return { response: error("unauthenticated", "Sign in to continue.", 401) } as const;
  const origin = request.headers.get("Origin");
  if (!origin || !allowedOrigins(env).includes(origin)) {
    return { response: error("origin_not_allowed", "This request origin is not allowed.", 403) } as const;
  }
  const csrf = request.headers.get("X-CSRF-Token") ?? "";
  if (!csrf || !session.csrf_hash || await sha256(csrf) !== session.csrf_hash) {
    return { response: error("csrf_failed", "The security token is missing or invalid.", 403) } as const;
  }
  return { session } as const;
}
export function id(prefix: string) { return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`; }

/** The homepage's smaller sections. Anything unexpected is dropped and every text is capped. */
export function parseExtras(value: unknown) {
  const v = (value ?? {}) as Record<string, unknown>;
  const text = (x: unknown, max: number) => typeof x === "string" ? x.trim().slice(0, max) : "";
  const list = (x: unknown) => Array.isArray(x) ? x : [];
  return {
    now: text(v.now, 600),
    quote: text(v.quote, 400),
    quote_by: text(v.quote_by, 120),
    timeline: list(v.timeline).slice(0, 30).flatMap((row) => {
      const r = (row ?? {}) as Record<string, unknown>;
      const title = text(r.title, 120);
      return title ? [{ id: text(r.id, 64) || id("tml"), when: text(r.when, 40), title, note: text(r.note, 300) }] : [];
    }),
    interests: list(v.interests).map((x) => text(x, 60)).filter(Boolean).slice(0, 40),
    contact: text(v.contact, 300),
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text(v.email, 200)) ? text(v.email, 200) : "",
  };
}

const noteSection = (noteId: string) => `note_${noteId}`.slice(0, 64);

/** The homepage config without one note's public copy, in the live page and any unpublished draft. */
export function withoutNote(config: Record<string, unknown>, noteId: string): Record<string, unknown> {
  const gone = noteSection(noteId);
  const result = { ...config };
  if (Array.isArray(result.sections)) result.sections = (result.sections as { id?: string }[]).filter((s) => s.id !== gone);
  if (result.draft && typeof result.draft === "object") result.draft = withoutNote(result.draft as Record<string, unknown>, noteId);
  return result;
}

/** Drops selected ids that are private, unlisted or deleted before they leave the server. */
async function publicConfig(env: Env, config: Record<string, unknown>) {
  const result = { ...config };
  delete result.draft;
  if (Array.isArray(result.sections)) {
    let sections = (result.sections as { id?: string; hidden?: boolean }[]).filter((section) => !section.hidden);
    // Never serve the copy of a note that is in Trash or gone, however it got there.
    if (sections.some((s) => s.id?.startsWith("note_fil_"))) {
      const rows = await env.DB.prepare("SELECT id FROM files WHERE kind='file' AND deleted_at IS NULL").all<{ id: string }>();
      const alive = new Set(rows.results.map((row) => noteSection(row.id)));
      sections = sections.filter((s) => !s.id?.startsWith("note_fil_") || alive.has(s.id));
    }
    result.sections = sections;
  }
  for (const [key, table] of [["selected_project_ids", "projects"], ["selected_bookmark_ids", "bookmarks"], ["selected_collection_ids", "collections"]]) {
    if (!Array.isArray(result[key])) continue;
    const rows = await env.DB.prepare(`SELECT id FROM ${table} WHERE visibility='public' AND deleted_at IS NULL`).all<{ id: string }>();
    const visible = new Set(rows.results.map((row) => row.id));
    result[key] = (result[key] as string[]).filter((item) => visible.has(item));
  }
  return result;
}

/** Runs a note query with the folder columns, or without them until migration 0027 is applied. */
async function withPlace<T>(query: (columns: string) => Promise<T>): Promise<T> {
  try { return await query(",note_folder AS folder,note_sort AS sort"); }
  catch (e) {
    if (!String(e).includes("no such column")) throw e;
    return query("");
  }
}

const app = {
  async scheduled(_event: unknown, env: Env): Promise<void> {
    // One request at most; a failure must not hold up the work below.
    await purgeBlobs(env).catch(() => 0);
    // Both call providers, and one run only has room for one of them.
    const advanced = await advanceOperations(env).catch(() => 0);
    if (!advanced) await syncStalest(env);
  },
  async fetch(request: Request, env: Env, ctx?: Context): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const allowed = allowedOrigins(env);
    const cors = new Headers();
    if (origin && allowed.includes(origin)) {
      cors.set("access-control-allow-origin", origin);
      cors.set("access-control-allow-credentials", "true");
      cors.set("vary", "Origin");
    }
    cors.set("access-control-allow-methods", "GET, POST, PATCH, DELETE, OPTIONS");
    cors.set("access-control-allow-headers", "Content-Type, X-CSRF-Token");
    cors.set("access-control-max-age", "86400");
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    let response: Response;
    const reading = await readingRoutes(request, env, url);
    if (reading) {
      const headers = new Headers(reading.headers);
      cors.forEach((value, key) => headers.set(key, value));
      headers.set("x-api-version", "1");
      return new Response(reading.body, { status: reading.status, headers });
    }
    const broker = await backupBrokerRoutes(request, env, url);
    if (broker) return broker;
    const backups = await backupRoutes(request, env, url);
    if (backups) return backups;
    const library = await libraryRoutes(request, env, url);
    if (library) return library;
    const drive = await driveRoutes(request, env, url);
    if (drive) return drive;
    const reader = await readerRoutes(request, env, url);
    if (reader) return reader;
    const owned = await guestRoutes(request, env, url) ?? await ownerRoutes(request, env, url);
    if (owned) {
      response = owned;
    } else if (url.pathname === "/api/v1/auth/forgot" && request.method === "POST") {
      response = await forgot(request, env, ctx);
    } else if (url.pathname === "/health" && request.method === "GET") {
      response = json({ ok: true, service: "offorodo-space-api", version: API_VERSION });
    } else if (url.pathname === "/api/v1/status" && request.method === "GET") {
      try {
        await env.DB.prepare("SELECT 1 AS ok").first();
        response = json({ ok: true, api: API_VERSION, database: "connected" });
      } catch { response = json({ ok: false, api: API_VERSION, database: "unavailable" }, 503); }
    } else if (url.pathname === "/api/v1/auth/login" && request.method === "POST") {
      const body = await bodyJson(request);
      const username = typeof body?.username === "string" ? body.username.trim() : "";
      const password = typeof body?.password === "string" ? body.password : "";
      if (!username || !password || username.length > 64 || password.length > 1024) {
        response = error("validation_failed", "Enter a valid username and password.", 422);
      } else if (!env.PASSWORD_PEPPER || env.PASSWORD_PEPPER.length < 32) {
        response = error("server_not_configured", "Authentication is not configured.", 503);
      } else if (!origin || !allowed.includes(origin)) {
        response = error("origin_not_allowed", "This request origin is not allowed.", 403);
      } else {
        const user = await env.DB.prepare("SELECT id, username, role, password_hash FROM users WHERE username = ? COLLATE NOCASE AND status = 'active'").bind(username).first<{id:string;username:string;role:string;password_hash:string|null}>();
        const key = await sha256(`${env.PASSWORD_PEPPER}:${username.toLowerCase()}:${request.headers.get("CF-Connecting-IP") ?? "unknown"}`);
        const attempt = await env.DB.prepare("SELECT failures, locked_until FROM login_attempts WHERE key = ?").bind(key).first<{failures:number;locked_until:string|null}>();
        const locked = !!attempt?.locked_until && attempt.locked_until > new Date().toISOString();
        const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
        // Per address across all usernames, and per username and address even when sent in parallel.
        const flooded = await hit(env, `login-ip:${ip}`, 15 * 60_000) > 30 || await hit(env, `login-try:${key}`, 15 * 60_000) > 10;
        const locked2 = locked || flooded;
        const valid = locked2 ? false : await verifyPassword(password, user?.password_hash ?? null, env.PASSWORD_PEPPER);
        if (locked2 || !user || !valid) {
          if (!locked2) {
            const failures = (attempt?.failures ?? 0) + 1;
            const lockMs = failures >= 5 ? Math.min(60 * 60_000, 60_000 * 2 ** Math.min(failures - 5, 5)) : 0;
            await env.DB.prepare(`INSERT INTO login_attempts (key, failures, window_started_at, locked_until)
              VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET failures = excluded.failures,
              locked_until = excluded.locked_until`).bind(key, failures, new Date().toISOString(), lockMs ? new Date(Date.now() + lockMs).toISOString() : null).run();
          }
          await env.DB.prepare("INSERT INTO audit_events (id,user_id,action,metadata_json) VALUES (?,NULL,?,?)").bind(id("evt"), "auth.login_failed", JSON.stringify({ username_hash: await sha256(username.toLowerCase()), ip_hash: await sha256(`${env.PASSWORD_PEPPER}:${request.headers.get("CF-Connecting-IP") ?? "unknown"}`), reason: locked2 ? "rate_limited" : "invalid_credentials" })).run();
          response = error(locked2 ? "rate_limited" : "invalid_credentials", locked2 ? "Too many attempts. Try again later." : "Invalid username or password.", locked2 ? 429 : 401, locked2 ? { "retry-after": "60" } : {});
        } else {
          await env.DB.prepare("DELETE FROM login_attempts WHERE key = ?").bind(key).run();
          await env.DB.prepare("DELETE FROM login_attempts WHERE key = ?").bind(await sha256(`login-try:${key}`)).run();
          const token = randomToken();
          const csrf = randomToken();
          const sessionId = id("ses");
          const expires = new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString();
          await env.DB.prepare("INSERT INTO sessions (id,user_id,token_hash,csrf_hash,csrf_token,expires_at) VALUES (?,?,?,?,?,?)")
            .bind(sessionId, user.id, await sha256(token), await sha256(csrf), csrf, expires).run();
          await recordActivity(env, user.id, "auth.login");
          response = json({ data: { session: { id: sessionId, expires_at: expires, created_at: new Date().toISOString() }, user: { id: user.id, username: user.username, role: user.role }, csrf_token: csrf } }, 200, { "set-cookie": cookie(token, SESSION_DAYS * 86400) });
        }
      }
    } else if (url.pathname === "/api/v1/auth/session" && request.method === "GET") {
      const session = await currentSession(request, env);
      response = session ? json({ data: { session: { id: session.id, expires_at: session.expires_at, created_at: session.created_at }, user: { id: session.guest ? "guest" : session.user_id, username: session.username, role: session.role }, csrf_token: session.csrf_token, ...(session.guest ? { guest: { label: session.guest.label, sections: session.guest.sections } } : {}) } }) : error("unauthenticated", "Sign in to continue.", 401);
    } else if (url.pathname === "/api/v1/auth/logout" && request.method === "POST") {
      const checked = await requireMutation(request, env);
      if (checked.response) response = checked.response;
      else {
        if (checked.session.guest) await env.DB.prepare("DELETE FROM guest_sessions WHERE id = ?").bind(checked.session.id).run();
        else await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").bind(new Date().toISOString(), checked.session.id).run();
        response = new Response(null, { status: 204, headers: { "cache-control": "no-store", "set-cookie": cookie("", 0) } });
      }
    } else if (url.pathname === "/api/v1/vaults" && request.method === "GET") {
      const session = await currentSession(request, env);
      if (!session) response = error("unauthenticated", "Sign in to continue.", 401);
      else {
        const result = await env.DB.prepare("SELECT id,name,description,created_at,updated_at FROM vaults WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC").bind(session.user_id).all();
        response = json({ data: result.results, page: { limit: 50, next_cursor: null, has_more: false } });
      }
    } else if (/^\/api\/v1\/vaults\/[^/]+$/.test(url.pathname) && (request.method === "PATCH" || request.method === "DELETE")) {
      const checked = await requireMutation(request, env);
      if (checked.response) response = checked.response;
      else {
        const vaultId = url.pathname.split("/")[4]!;
        const userId = checked.session.user_id;
        const done = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
        const vault = await env.DB.prepare("SELECT id FROM vaults WHERE id=? AND user_id=? AND deleted_at IS NULL").bind(vaultId, userId).first();
        if (!vault) response = error("not_found", "Vault not found.", 404);
        else if (request.method === "PATCH") {
          const body = await bodyJson(request);
          const name = typeof body?.name === "string" ? body.name.trim() : "";
          if (!name || name.length > 200) response = error("validation_failed", "Vault name is required (200 characters maximum).", 422);
          else {
            // updated_at is left alone, so renaming does not reorder the list.
            try { await env.DB.prepare("UPDATE vaults SET name=? WHERE id=? AND user_id=?").bind(name, vaultId, userId).run(); response = done(); }
            catch (e) { if (!String(e).includes("UNIQUE")) throw e; response = error("conflict", "A vault with that name already exists.", 409); }
          }
        } else {
          const other = await env.DB.prepare("SELECT id FROM vaults WHERE user_id=? AND deleted_at IS NULL AND id<>? ORDER BY created_at LIMIT 1").bind(userId, vaultId).first<{ id: string }>();
          const used = await env.DB.prepare("SELECT id FROM files WHERE vault_id=? AND deleted_at IS NULL LIMIT 1").bind(vaultId).first();
          if (!other) response = error("conflict", "You cannot delete your only vault.", 409);
          else if (used) response = error("conflict", "Move or delete the notes in this vault first.", 409);
          else {
            await env.DB.batch([
              // Trashed notes move on, so they can still be restored.
              env.DB.prepare("UPDATE files SET vault_id=? WHERE vault_id=? AND deleted_at IS NOT NULL").bind(other.id, vaultId),
              // The suffix frees the name for a new vault.
              env.DB.prepare("UPDATE vaults SET deleted_at=?, name=name||' #'||id WHERE id=? AND user_id=?").bind(new Date().toISOString(), vaultId, userId),
            ]);
            response = done();
          }
        }
      }
    } else if (url.pathname === "/api/v1/bookmark-vaults" && request.method === "GET") {
      const session = await currentSession(request, env);
      if (!session) response = error("unauthenticated", "Sign in to continue.", 401);
      else {
        const list = () => env.DB.prepare("SELECT id,name,created_at FROM bookmark_vaults WHERE user_id=? ORDER BY created_at").bind(session.user_id).all();
        let rows = (await list()).results;
        if (!rows.length) {
          await env.DB.prepare("INSERT OR IGNORE INTO bookmark_vaults (id,user_id,name,created_at) VALUES (?,?,'Bookmarks',?)").bind(id("bvl"), session.user_id, new Date().toISOString()).run();
          rows = (await list()).results;
        }
        response = json({ data: rows });
      }
    } else if (/^\/api\/v1\/bookmark-vaults(\/[^/]+)?$/.test(url.pathname) && ["POST", "PATCH", "DELETE"].includes(request.method)) {
      const checked = await requireMutation(request, env);
      if (checked.response) response = checked.response;
      else {
        const vaultId = url.pathname.split("/")[4];
        const userId = checked.session.user_id;
        const done = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
        const body = request.method === "DELETE" ? null : await bodyJson(request);
        const name = typeof body?.name === "string" ? body.name.trim() : "";
        const taken = () => error("conflict", "A vault with that name already exists.", 409);
        const invalid = () => error("validation_failed", "Vault name is required (200 characters maximum).", 422);
        const owned = vaultId ? await env.DB.prepare("SELECT id FROM bookmark_vaults WHERE id=? AND user_id=?").bind(vaultId, userId).first() : null;
        if ((request.method === "POST") === !!vaultId) response = error("not_found", "Route not found.", 404);
        else if (vaultId && !owned) response = error("not_found", "Vault not found.", 404);
        else if (request.method === "DELETE") {
          const other = await env.DB.prepare("SELECT id FROM bookmark_vaults WHERE user_id=? AND id<>? ORDER BY created_at LIMIT 1").bind(userId, vaultId).first<{ id: string }>();
          if (!other) response = error("conflict", "You cannot delete your only vault.", 409);
          else {
            await env.DB.batch([
              env.DB.prepare("UPDATE bookmarks SET vault_id=? WHERE vault_id=? AND user_id=?").bind(other.id, vaultId, userId),
              env.DB.prepare("DELETE FROM bookmark_vaults WHERE id=? AND user_id=?").bind(vaultId, userId),
            ]);
            response = done();
          }
        } else if (!name || name.length > 200) response = invalid();
        else {
          try {
            if (vaultId) { await env.DB.prepare("UPDATE bookmark_vaults SET name=? WHERE id=? AND user_id=?").bind(name, vaultId, userId).run(); response = done(); }
            else {
              const made = { id: id("bvl"), name, created_at: new Date().toISOString() };
              await env.DB.prepare("INSERT INTO bookmark_vaults (id,user_id,name,created_at) VALUES (?,?,?,?)").bind(made.id, userId, name, made.created_at).run();
              response = json({ data: made }, 201);
            }
          } catch (e) { if (!String(e).includes("UNIQUE")) throw e; response = taken(); }
        }
      }
    } else if (url.pathname === "/api/v1/vaults" && request.method === "POST") {
      const checked = await requireMutation(request, env);
      if (checked.response) response = checked.response;
      else {
        const body = await bodyJson(request);
        const name = typeof body?.name === "string" ? body.name.trim() : "";
        if (!name || name.length > 200) response = error("validation_failed", "Vault name is required (200 characters maximum).", 422);
        else {
          const vaultId = id("vlt");
          const now = new Date().toISOString();
          try {
            await env.DB.prepare("INSERT INTO vaults (id,user_id,name,description,created_at,updated_at) VALUES (?,?,?,?,?,?)")
              .bind(vaultId, checked.session.user_id, name, typeof body?.description === "string" ? body.description.slice(0, 500) : null, now, now).run();
            response = json({ data: { id: vaultId, name, description: typeof body?.description === "string" ? body.description.slice(0, 500) : null, created_at: now, updated_at: now } }, 201);
          } catch { response = error("conflict", "A vault with that name already exists.", 409); }
        }
      }
    } else {
      const notesMatch = url.pathname.match(/^\/api\/v1\/vaults\/([^/]+)\/notes$/);
      const collectionMatch = url.pathname.match(/^\/api\/v1\/collections\/([^/]+)$/);
      const collectionItemMatch = url.pathname.match(/^\/api\/v1\/collections\/([^/]+)\/items(?:\/([^/]+)\/([^/]+))?$/);
      if (url.pathname === "/api/v1/collections" && request.method === "GET") {
        const session = await currentSession(request, env);
        if (!session) response = error("unauthenticated", "Sign in to continue.", 401);
        else {
          const rows = await env.DB.prepare("SELECT id,title,description,visibility,sort_order,created_at,updated_at FROM collections WHERE user_id=? AND deleted_at IS NULL ORDER BY sort_order,updated_at DESC LIMIT 200").bind(session.user_id).all();
          response = json({ data: rows.results });
        }
      } else if (url.pathname === "/api/v1/collections" && request.method === "POST") {
        const checked = await requireMutation(request, env);
        if (checked.response) response = checked.response;
        else {
          const body = await bodyJson(request);
          const title = typeof body?.title === "string" ? body.title.trim() : "";
          if (!title || title.length > 160) response = error("validation_failed","Collection title is required (160 characters maximum).",422);
          else {
            const collectionId=id("col"), now=new Date().toISOString();
            const description=typeof body?.description==="string"?body.description.slice(0,2000):"";
            await env.DB.prepare("INSERT INTO collections (id,user_id,title,description,created_at,updated_at) VALUES (?,?,?,?,?,?)").bind(collectionId,checked.session.user_id,title,description,now,now).run();
            response=json({data:{id:collectionId,title,description,visibility:"private",sort_order:0,created_at:now,updated_at:now}},201);
          }
        }
      } else if (collectionItemMatch && collectionItemMatch[2] && request.method === "DELETE") {
        const checked=await requireMutation(request,env);
        if(checked.response) response=checked.response;
        else {
          const [collectionId,itemType,itemId]=collectionItemMatch.slice(1);
          const owned=await env.DB.prepare("SELECT id FROM collections WHERE id=? AND user_id=? AND deleted_at IS NULL").bind(collectionId,checked.session.user_id).first();
          if(!owned) response=error("not_found","Collection not found.",404);
          else {
            const result=await env.DB.prepare("DELETE FROM collection_items WHERE collection_id=? AND item_type=? AND item_id=?").bind(collectionId,itemType,itemId).run();
            response=result.meta.changes?new Response(null,{status:204,headers:{"cache-control":"no-store"}}):error("not_found","Collection item not found.",404);
          }
        }
      } else if (collectionItemMatch && !collectionItemMatch[2] && request.method === "POST") {
        const checked=await requireMutation(request,env);
        if(checked.response) response=checked.response;
        else {
          const collectionId=collectionItemMatch[1];
          const body=await bodyJson(request);
          const itemType=body?.item_type;
          const itemId=typeof body?.item_id==="string"?body.item_id:"";
          const owned=await env.DB.prepare("SELECT id FROM collections WHERE id=? AND user_id=? AND deleted_at IS NULL").bind(collectionId,checked.session.user_id).first();
          let itemOwned:unknown=null;
          if(checked.session.guest && !checked.session.guest.sections.includes(sectionOfItem[String(itemType)])) return error("forbidden","Your temporary password does not allow that section.",403);
          if(itemType==="project") itemOwned=await env.DB.prepare("SELECT id FROM projects WHERE id=? AND user_id=? AND deleted_at IS NULL").bind(itemId,checked.session.user_id).first();
          else if(itemType==="bookmark") itemOwned=await env.DB.prepare("SELECT id FROM bookmarks WHERE id=? AND user_id=? AND kind='bookmark' AND deleted_at IS NULL").bind(itemId,checked.session.user_id).first();
          else if(itemType==="note") itemOwned=await env.DB.prepare("SELECT f.id FROM files f JOIN vaults v ON v.id=f.vault_id WHERE f.id=? AND v.user_id=? AND v.deleted_at IS NULL AND f.deleted_at IS NULL AND f.kind='file' AND lower(f.name) LIKE '%.md'").bind(itemId,checked.session.user_id).first();
          if(!owned) response=error("not_found","Collection not found.",404);
          else if(!["project","bookmark","note"].includes(String(itemType)) || !itemId || !itemOwned) response=error("validation_failed","Choose an item that belongs to your vault.",422);
          else {
            try {
              await env.DB.prepare("INSERT INTO collection_items (collection_id,item_type,item_id) VALUES (?,?,?)").bind(collectionId,itemType,itemId).run();
              response=json({data:{collection_id:collectionId,item_type:itemType,item_id:itemId}},201);
            } catch { response=error("conflict","This item is already in the collection.",409); }
          }
        }
      } else if (collectionMatch && request.method === "GET") {
        const session=await currentSession(request,env);
        if(!session) response=error("unauthenticated","Sign in to continue.",401);
        else {
          const collection=await env.DB.prepare("SELECT id,title,description,visibility,sort_order,created_at,updated_at FROM collections WHERE id=? AND user_id=? AND deleted_at IS NULL").bind(collectionMatch[1],session.user_id).first();
          if(!collection) response=error("not_found","Collection not found.",404);
          else {
            const items=await env.DB.prepare(`SELECT ci.item_type,ci.item_id,ci.sort_order,ci.created_at,
              CASE ci.item_type WHEN 'project' THEN (SELECT title FROM projects WHERE id=ci.item_id AND user_id=? AND deleted_at IS NULL)
                WHEN 'bookmark' THEN (SELECT title FROM bookmarks WHERE id=ci.item_id AND user_id=? AND deleted_at IS NULL)
                WHEN 'note' THEN (SELECT name FROM files WHERE id=ci.item_id AND deleted_at IS NULL) END AS item_title
              FROM collection_items ci WHERE ci.collection_id=? ORDER BY ci.sort_order,ci.created_at DESC`).bind(session.user_id,session.user_id,collectionMatch[1]).all();
            const guest=session.guest;
            response=json({data:{...collection,items:items.results.filter(item=>item.item_title&&(!guest||guest.sections.includes(sectionOfItem[String(item.item_type)])))}});
          }
        }
      } else if (collectionMatch && request.method === "PATCH") {
        const checked=await requireMutation(request,env);
        if(checked.response) response=checked.response;
        else {
          const existing=await env.DB.prepare("SELECT * FROM collections WHERE id=? AND user_id=? AND deleted_at IS NULL").bind(collectionMatch[1],checked.session.user_id).first<Record<string,unknown>>();
          const body=await bodyJson(request);
          if(!existing) response=error("not_found","Collection not found.",404);
          else if(!body) response=error("validation_failed","A JSON object is required.",422);
          else {
            const title=typeof body.title==="string"?body.title.trim():String(existing.title);
            const description=typeof body.description==="string"?body.description.slice(0,2000):String(existing.description??"");
            const visibility=["private","unlisted","public"].includes(String(body.visibility))?String(body.visibility):String(existing.visibility);
            if(!title||title.length>160) response=error("validation_failed","Collection title is required.",422);
            else {
              const now=new Date().toISOString();
              await env.DB.prepare("UPDATE collections SET title=?,description=?,visibility=?,updated_at=? WHERE id=? AND user_id=?").bind(title,description,visibility,now,collectionMatch[1],checked.session.user_id).run();
              response=json({data:{id:collectionMatch[1],title,description,visibility,sort_order:existing.sort_order,created_at:existing.created_at,updated_at:now}});
            }
          }
        }
      } else if (collectionMatch && request.method === "DELETE") {
        const checked=await requireMutation(request,env);
        if(checked.response) response=checked.response;
        else {
          const now=new Date().toISOString();
          const result=await env.DB.prepare("UPDATE collections SET deleted_at=?,updated_at=? WHERE id=? AND user_id=? AND deleted_at IS NULL").bind(now,now,collectionMatch[1],checked.session.user_id).run();
          response=result.meta.changes?new Response(null,{status:204,headers:{"cache-control":"no-store"}}):error("not_found","Collection not found.",404);
        }
      } else if (url.pathname === "/api/v1/homepage" && request.method === "GET") {
        const session = await currentSession(request, env);
        if (!session) response = error("unauthenticated", "Sign in to continue.", 401);
        else {
          const row = await env.DB.prepare("SELECT config_json FROM homepage_config WHERE user_id=?").bind(session.user_id).first<{config_json:string}>();
          response = json({data: row ? JSON.parse(row.config_json) : {title:"A place for things worth keeping",description:"Projects, notes, photographs and ideas, gathered with care.",show_projects:true,show_bookmarks:false,show_collections:false}});
        }
      } else if (url.pathname === "/api/v1/homepage" && request.method === "PATCH") {
        const checked = await requireMutation(request, env);
        if (checked.response) response = checked.response;
        else {
          const body = await bodyJson(request);
          const title = typeof body?.title === "string" ? body.title.trim().slice(0,120) : "";
          const description = typeof body?.description === "string" ? body.description.trim().slice(0,300) : "";
          if (!title || !description) response = error("validation_failed","Homepage title and description are required.",422);
          else {
            const selectedIds = (value: unknown) => Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= 128))].slice(0,100) : [];
            const stored = await env.DB.prepare("SELECT config_json FROM homepage_config WHERE user_id=?").bind(checked.session.user_id).first<{config_json:string}>();
            const { draft: oldDraft, ...live } = (stored ? JSON.parse(stored.config_json) : {}) as Record<string, unknown>;
            const sections = Array.isArray(body?.sections) ? body.sections.slice(0,100).flatMap((value) => {
              const s = (value ?? {}) as Record<string, unknown>;
              const heading = typeof s.heading === "string" ? s.heading.trim().slice(0,120) : "";
              return heading ? [{ id: typeof s.id === "string" && s.id ? s.id.slice(0,64) : id("sec"), heading, body: typeof s.body === "string" ? s.body.slice(0,2000) : "", hidden: s.hidden === true }] : [];
            }) : (body?.draft === true ? (oldDraft as Record<string, unknown> | undefined)?.sections ?? live.sections : live.sections);
            const text = (v: unknown, max: number) => typeof v === "string" ? v.trim().slice(0, max) : "";
            const names = (v: unknown) => selectedIds(v).slice(0, 30);
            // Older clients omit these, so keep what was stored.
            const kept = (body?.draft === true ? { ...live, ...(oldDraft as object | undefined) } : live) as Record<string, unknown>;
            const links = Array.isArray(body?.links) ? body.links.slice(0, 30).flatMap((value) => {
              const l = (value ?? {}) as Record<string, unknown>;
              const title = text(l.title, 120), url = text(l.url, 500);
              return title && /^https?:\/\//i.test(url) ? [{ id: text(l.id, 64) || id("lnk"), title, url, note: text(l.note, 200) }] : [];
            }) : kept.links;
            const config = {
              title, description, sections, links,
              extras: body?.extras && typeof body.extras === "object" ? parseExtras(body.extras) : kept.extras,
              order: Array.isArray(body?.order) ? names(body.order) : kept.order,
              hidden_blocks: Array.isArray(body?.hidden_blocks) ? names(body.hidden_blocks) : kept.hidden_blocks,
              show_projects:body?.show_projects===true,
              show_bookmarks:body?.show_bookmarks===true,
              show_collections:body?.show_collections===true,
              selected_project_ids:selectedIds(body?.selected_project_ids),
              selected_bookmark_ids:selectedIds(body?.selected_bookmark_ids),
              selected_collection_ids:selectedIds(body?.selected_collection_ids)
            };
            await env.DB.prepare("INSERT INTO homepage_config (user_id,config_json,updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET config_json=excluded.config_json,updated_at=excluded.updated_at").bind(checked.session.user_id,JSON.stringify(
              body?.draft === true ? { ...(stored ? live : {title:"A place for things worth keeping",description:"Projects, notes, photographs and ideas, gathered with care.",show_projects:true,show_bookmarks:false,show_collections:false}), draft: config }
              : body?.publish === true || !oldDraft ? config : { ...config, draft: oldDraft }),new Date().toISOString()).run();
            response = json({data:config});
          }
        }
      } else if (url.pathname === "/api/v1/theme" && request.method === "GET") {
        const session = await currentSession(request, env);
        response = session ? json({ data: await readTheme(env.DB, session.user_id) }) : error("unauthenticated", "Sign in to continue.", 401);
      } else if (url.pathname === "/api/v1/theme" && request.method === "PATCH") {
        const checked = await requireMutation(request, env);
        if (checked.response) response = checked.response;
        else {
          const state = parseTheme(await bodyJson(request));
          if (!state) response = error("validation_failed", "Check the theme name and CSS (50,000 characters maximum, 10 themes).", 422);
          else { await writeTheme(env.DB, checked.session.user_id, state); response = json({ data: state }); }
        }
      } else if (url.pathname === "/api/v1/public/theme" && request.method === "GET") {
        const owner = await env.DB.prepare("SELECT id FROM users WHERE role='owner' AND status='active' LIMIT 1").first<{id:string}>();
        response = json({ data: owner ? publicTheme(await readTheme(env.DB, owner.id)) : null });
      } else if (url.pathname === "/api/v1/public/homepage" && request.method === "GET") {
        const owner = await env.DB.prepare("SELECT id FROM users WHERE role='owner' AND status='active' LIMIT 1").first<{id:string}>();
        if (!owner) response = json({data:null});
        else {
          const row = await env.DB.prepare("SELECT config_json FROM homepage_config WHERE user_id=?").bind(owner.id).first<{config_json:string}>();
          response = json({data:row ? await publicConfig(env, JSON.parse(row.config_json)) : {title:"A place for things worth keeping",description:"Projects, notes, photographs and ideas, gathered with care.",show_projects:true,show_bookmarks:false,show_collections:false}});
        }
      } else if (url.pathname === "/api/v1/bookmarks" && request.method === "GET") {
        const session = await currentSession(request, env);
        if (!session) response = error("unauthenticated", "Sign in to continue.", 401);
        else {
          const rows = await env.DB.prepare(`SELECT id,title,url,description,tags_json,visibility,category,sort_order,created_at,updated_at,vault_id
            FROM bookmarks WHERE user_id=? AND kind='bookmark' AND deleted_at IS NULL ORDER BY sort_order ASC, updated_at DESC LIMIT 300`).bind(session.user_id).all();
          response = json({ data: rows.results });
        }
      } else if (url.pathname === "/api/v1/bookmarks" && request.method === "POST") {
        const checked = await requireMutation(request, env);
        if (checked.response) response = checked.response;
        else {
          const body = await bodyJson(request);
          const title = typeof body?.title === "string" ? body.title.trim() : "";
          const target = typeof body?.url === "string" ? body.url.trim() : "";
          const validUrl = (value: string) => { try { const parsed = new URL(value); return parsed.protocol === "https:" || parsed.protocol === "http:"; } catch { return false; } };
          const visibility = !checked.session.guest && (body?.visibility === "public" || body?.visibility === "unlisted") ? body.visibility : "private";
          const tags = Array.isArray(body?.tags) ? body.tags.filter((tag): tag is string => typeof tag === "string").map((tag) => tag.trim()).filter(Boolean).slice(0, 30) : [];
          const vaultId = typeof body?.vault_id === "string" && body.vault_id ? body.vault_id : null;
          if (!title || title.length > 200 || !validUrl(target)) response = error("validation_failed", "Enter a title and valid HTTP(S) URL.", 422);
          else if (vaultId && !await env.DB.prepare("SELECT id FROM bookmark_vaults WHERE id=? AND user_id=?").bind(vaultId, checked.session.user_id).first()) response = error("not_found", "Vault not found.", 404);
          else {
            const bookmarkId = id("bkm");
            const now = new Date().toISOString();
            const description = typeof body?.description === "string" ? body.description.slice(0, 2000) : "";
            const category = typeof body?.category === "string" && body.category.trim() ? body.category.trim().slice(0, 80) : "General";
            await env.DB.prepare(`INSERT INTO bookmarks (id,user_id,title,url,description,tags_json,visibility,category,created_at,updated_at,vault_id)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`).bind(bookmarkId, checked.session.user_id, title, target, description, JSON.stringify(tags), visibility, category, now, now, vaultId).run();
            response = json({ data: { id: bookmarkId, title, url: target, description, tags_json: JSON.stringify(tags), visibility, category, sort_order: 0, created_at: now, updated_at: now, vault_id: vaultId } }, 201);
          }
        }
      } else if (url.pathname.startsWith("/api/v1/bookmarks/") && request.method === "PATCH") {
        const checked = await requireMutation(request, env);
        if (checked.response) response = checked.response;
        else {
          const bookmarkId = url.pathname.slice("/api/v1/bookmarks/".length);
          const existing = await env.DB.prepare("SELECT * FROM bookmarks WHERE id=? AND user_id=? AND kind='bookmark' AND deleted_at IS NULL").bind(bookmarkId, checked.session.user_id).first<Record<string, unknown>>();
          const body = await bodyJson(request);
          if (!existing) response = error("not_found", "Bookmark not found.", 404);
          else if (!body) response = error("validation_failed", "A JSON object is required.", 422);
          else {
            const title = typeof body.title === "string" ? body.title.trim() : String(existing.title);
            const target = typeof body.url === "string" ? body.url.trim() : String(existing.url);
            const validUrl = (value: string) => { try { const parsed = new URL(value); return parsed.protocol === "https:" || parsed.protocol === "http:"; } catch { return false; } };
            const visibility = ["private","unlisted","public"].includes(String(body.visibility)) ? String(body.visibility) : String(existing.visibility);
            const tags = Array.isArray(body.tags) ? body.tags.filter((tag): tag is string => typeof tag === "string").map((tag) => tag.trim()).filter(Boolean).slice(0, 30) : JSON.parse(String(existing.tags_json)) as string[];
            const vaultId = typeof body.vault_id === "string" && body.vault_id ? body.vault_id : (existing.vault_id as string | null) ?? null;
            if (!title || title.length > 200 || !validUrl(target)) response = error("validation_failed", "Enter a title and valid HTTP(S) URL.", 422);
            else if (vaultId !== (existing.vault_id ?? null) && !await env.DB.prepare("SELECT id FROM bookmark_vaults WHERE id=? AND user_id=?").bind(vaultId, checked.session.user_id).first()) response = error("not_found", "Vault not found.", 404);
            else {
              const now = new Date().toISOString();
              const description = typeof body.description === "string" ? body.description.slice(0, 2000) : String(existing.description ?? "");
              const category = typeof body.category === "string" ? body.category.trim().slice(0, 80) || "General" : String(existing.category ?? "General");
              const sortOrder = Number.isInteger(body.sort_order) ? Number(body.sort_order) : Number(existing.sort_order ?? 0);
              await env.DB.prepare(`UPDATE bookmarks SET title=?,url=?,description=?,tags_json=?,visibility=?,category=?,sort_order=?,updated_at=?,vault_id=? WHERE id=? AND user_id=? AND deleted_at IS NULL`)
                .bind(title,target,description,JSON.stringify(tags),visibility,category,sortOrder,now,vaultId,bookmarkId,checked.session.user_id).run();
              response = json({ data: { id: bookmarkId,title,url:target,description,tags_json:JSON.stringify(tags),visibility,category,sort_order:sortOrder,created_at:existing.created_at,updated_at:now,vault_id:vaultId } });
            }
          }
        }
      } else if (url.pathname.startsWith("/api/v1/bookmarks/") && request.method === "DELETE") {
        const checked = await requireMutation(request, env);
        if (checked.response) response = checked.response;
        else {
          const bookmarkId = url.pathname.slice("/api/v1/bookmarks/".length);
          const now = new Date().toISOString();
          // Matches one row by its own id. Extension 2.4.0 also undoes Reading saves through this route.
          const result = await env.DB.prepare("UPDATE bookmarks SET deleted_at=?,updated_at=? WHERE id=? AND user_id=? AND deleted_at IS NULL").bind(now,now,bookmarkId,checked.session.user_id).run();
          response = result.meta.changes ? new Response(null,{status:204,headers:{"cache-control":"no-store"}}) : error("not_found","Bookmark not found.",404);
        }
      } else if (url.pathname === "/api/v1/public/collections" && request.method === "GET") {
        const rows = await env.DB.prepare(`SELECT id,title,description,sort_order,created_at,updated_at
          FROM collections WHERE visibility='public' AND deleted_at IS NULL
          ORDER BY sort_order ASC,updated_at DESC LIMIT 100`).all();
        response = json({ data: rows.results });
      } else if (url.pathname === "/api/v1/public/bookmarks" && request.method === "GET") {
        const rows = await env.DB.prepare(`SELECT id,title,url,description,tags_json,category,sort_order,created_at,updated_at
          FROM bookmarks WHERE kind='bookmark' AND visibility='public' AND deleted_at IS NULL ORDER BY sort_order ASC,updated_at DESC LIMIT 100`).all();
        response = json({ data: rows.results });
      } else if (url.pathname === "/api/v1/public/projects" && request.method === "GET") {
        const rows = await env.DB.prepare(`SELECT id,title,description,url,repository_url,preview_url,category,tags_json,sort_order,created_at,updated_at
          FROM projects WHERE visibility='public' AND deleted_at IS NULL ORDER BY sort_order ASC, updated_at DESC LIMIT 100`).all();
        response = json({ data: rows.results });
      } else if (url.pathname === "/api/v1/projects" && request.method === "GET") {
        const session = await currentSession(request, env);
        if (!session) response = error("unauthenticated", "Sign in to continue.", 401);
        else {
          const rows = await env.DB.prepare(`SELECT id,title,description,url,repository_url,preview_url,category,tags_json,visibility,sort_order,created_at,updated_at
            FROM projects WHERE user_id=? AND deleted_at IS NULL ORDER BY sort_order ASC, updated_at DESC LIMIT 200`).bind(session.user_id).all();
          response = json({ data: rows.results });
        }
      } else if (url.pathname === "/api/v1/projects" && request.method === "POST") {
        const checked = await requireMutation(request, env);
        if (checked.response) response = checked.response;
        else {
          const body = await bodyJson(request);
          const title = typeof body?.title === "string" ? body.title.trim() : "";
          const urlValue = typeof body?.url === "string" ? body.url.trim() : "";
          const validUrl = (value: string) => { try { const parsed = new URL(value); return parsed.protocol === "https:" || parsed.protocol === "http:"; } catch { return false; } };
          const repositoryUrl = typeof body?.repository_url === "string" && body.repository_url.trim() ? body.repository_url.trim() : null;
          const previewUrl = typeof body?.preview_url === "string" && body.preview_url.trim() ? body.preview_url.trim() : null;
          const visibility = !checked.session.guest && (body?.visibility === "public" || body?.visibility === "unlisted") ? body.visibility : "private";
          const tags = Array.isArray(body?.tags) ? body.tags.filter((tag): tag is string => typeof tag === "string").map((tag) => tag.trim()).filter(Boolean).slice(0, 20) : [];
          if (!title || title.length > 160 || !validUrl(urlValue) || (repositoryUrl && !validUrl(repositoryUrl)) || (previewUrl && !validUrl(previewUrl))) {
            response = error("validation_failed", "Enter a title and valid HTTP(S) project URLs.", 422);
          } else {
            const projectId = id("prj");
            const now = new Date().toISOString();
            await env.DB.prepare(`INSERT INTO projects (id,user_id,title,description,url,repository_url,preview_url,category,tags_json,visibility,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).bind(projectId, checked.session.user_id, title,
              typeof body?.description === "string" ? body.description.slice(0, 2000) : "",
              urlValue, repositoryUrl, previewUrl,
              typeof body?.category === "string" && body.category.trim() ? body.category.trim().slice(0, 60) : "Other",
              JSON.stringify(tags), visibility, now, now).run();
            response = json({ data: { id: projectId, title, description: typeof body?.description === "string" ? body.description.slice(0, 2000) : "", url: urlValue, repository_url: repositoryUrl, preview_url: previewUrl, category: typeof body?.category === "string" && body.category.trim() ? body.category.trim().slice(0, 60) : "Other", tags_json: JSON.stringify(tags), visibility, sort_order: 0, created_at: now, updated_at: now } }, 201);
          }
        }
      } else if (url.pathname.startsWith("/api/v1/projects/") && request.method === "PATCH") {
        const checked = await requireMutation(request, env);
        if (checked.response) response = checked.response;
        else {
          const projectId = url.pathname.slice("/api/v1/projects/".length);
          const existing = await env.DB.prepare("SELECT * FROM projects WHERE id=? AND user_id=? AND deleted_at IS NULL").bind(projectId, checked.session.user_id).first<Record<string, unknown>>();
          const body = await bodyJson(request);
          if (!existing) response = error("not_found", "Project not found.", 404);
          else if (!body) response = error("validation_failed", "A JSON object is required.", 422);
          else {
            const title = typeof body.title === "string" ? body.title.trim() : String(existing.title);
            const urlValue = typeof body.url === "string" ? body.url.trim() : String(existing.url);
            const validUrl = (value: string) => { try { const parsed = new URL(value); return parsed.protocol === "https:" || parsed.protocol === "http:"; } catch { return false; } };
            const repositoryUrl = body.repository_url === null ? null : typeof body.repository_url === "string" ? body.repository_url.trim() || null : existing.repository_url as string | null;
            const previewUrl = body.preview_url === null ? null : typeof body.preview_url === "string" ? body.preview_url.trim() || null : existing.preview_url as string | null;
            const visibility = body.visibility === "public" || body.visibility === "unlisted" || body.visibility === "private" ? body.visibility : String(existing.visibility);
            const tags = Array.isArray(body.tags) ? body.tags.filter((tag): tag is string => typeof tag === "string").map((tag) => tag.trim()).filter(Boolean).slice(0, 20) : JSON.parse(String(existing.tags_json)) as string[];
            if (!title || title.length > 160 || !validUrl(urlValue) || (repositoryUrl && !validUrl(repositoryUrl)) || (previewUrl && !validUrl(previewUrl))) {
              response = error("validation_failed", "Enter a title and valid HTTP(S) project URLs.", 422);
            } else {
              const now = new Date().toISOString();
              const description = typeof body.description === "string" ? body.description.slice(0, 2000) : String(existing.description ?? "");
              const category = typeof body.category === "string" ? body.category.trim().slice(0, 60) || "Other" : String(existing.category);
              const sortOrder = Number.isInteger(body.sort_order) ? Number(body.sort_order) : Number(existing.sort_order);
              await env.DB.prepare(`UPDATE projects SET title=?,description=?,url=?,repository_url=?,preview_url=?,category=?,tags_json=?,visibility=?,sort_order=?,updated_at=?
                WHERE id=? AND user_id=? AND deleted_at IS NULL`).bind(title, description, urlValue, repositoryUrl, previewUrl, category, JSON.stringify(tags), visibility, sortOrder, now, projectId, checked.session.user_id).run();
              response = json({ data: { id: projectId, title, description, url: urlValue, repository_url: repositoryUrl, preview_url: previewUrl, category, tags_json: JSON.stringify(tags), visibility, sort_order: sortOrder, created_at: existing.created_at, updated_at: now } });
            }
          }
        }
      } else if (url.pathname.startsWith("/api/v1/projects/") && request.method === "DELETE") {
        const checked = await requireMutation(request, env);
        if (checked.response) response = checked.response;
        else {
          const projectId = url.pathname.slice("/api/v1/projects/".length);
          const now = new Date().toISOString();
          const result = await env.DB.prepare("UPDATE projects SET deleted_at=?,updated_at=? WHERE id=? AND user_id=? AND deleted_at IS NULL").bind(now, now, projectId, checked.session.user_id).run();
          response = result.meta.changes ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } }) : error("not_found", "Project not found.", 404);
        }
      } else {
            if (notesMatch && request.method === "GET") {
        const session = await currentSession(request, env);
        if (!session) response = error("unauthenticated", "Sign in to continue.", 401);
        else {
          const vault = await env.DB.prepare("SELECT id FROM vaults WHERE id = ? AND user_id = ? AND deleted_at IS NULL").bind(notesMatch[1], session.user_id).first();
          if (!vault) response = error("not_found", "Vault not found.", 404);
          else {
            // `?include=content` saves the dashboard one request per note.
            const content = url.searchParams.get("include") === "content" ? "content," : "";
            const rows = await withPlace((place) => env.DB.prepare(`SELECT id,vault_id,path,${content}current_version AS revision,updated_at,note_color AS color,note_lock_salt AS lock_salt,note_lock_hash AS lock_hash${place} FROM files WHERE vault_id = (SELECT id FROM vaults WHERE id = ? AND user_id = ?) AND kind = 'file' AND lower(name) LIKE '%.md' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 500`)
              .bind(notesMatch[1], session.user_id).all<Record<string, unknown>>());
            response = json({ data: session.guest ? rows.results.map(forGuest) : rows.results, page: { limit: 500, next_cursor: null, has_more: false } });
          }
        }
      } else if (url.pathname.startsWith("/api/v1/notes/") && request.method === "GET") {
        const session = await currentSession(request, env);
        if (!session) response = error("unauthenticated", "Sign in to continue.", 401);
        else {
          const noteId = url.pathname.slice("/api/v1/notes/".length);
          const note = await withPlace((place) => env.DB.prepare(`SELECT f.id,f.vault_id,f.path,f.content,f.sha256 AS content_sha256,
            f.current_version AS revision,f.created_at,f.updated_at,
            f.note_color AS color,f.note_lock_salt AS lock_salt,f.note_lock_hash AS lock_hash${place.replaceAll(",", ",f.")}
            FROM files f JOIN vaults v ON v.id=f.vault_id
            WHERE f.id=? AND v.user_id=? AND v.deleted_at IS NULL AND f.kind='file'
              AND f.deleted_at IS NULL AND lower(f.name) LIKE '%.md'`).bind(noteId, session.user_id).first());
          response = note ? json({ data: session.guest ? forGuest(note as Record<string, unknown>) : note }) : error("not_found", "Note not found.", 404);
        }
      } else if (notesMatch && request.method === "POST") {
        const checked = await requireMutation(request, env);
        if (checked.response) response = checked.response;
        else {
          const vault = await env.DB.prepare("SELECT id FROM vaults WHERE id = ? AND user_id = ? AND deleted_at IS NULL").bind(notesMatch[1], checked.session.user_id).first();
          const body = await bodyJson(request);
          const path = typeof body?.path === "string" ? body.path : "";
          const content = typeof body?.content === "string" ? body.content : "";
          const name = path.split("/").filter(Boolean).at(-1) ?? "";
          if (!vault) response = error("not_found", "Vault not found.", 404);
          else if (path !== `/${name}` || path.length > 1024 || path.split("/").some((part) => part === "." || part === "..") || path.split("/").filter(Boolean).length !== 1 || !name.toLowerCase().endsWith(".md") || new TextEncoder().encode(content).length > 524288) response = error("validation_failed", "Use a root-level .md path and note content up to 512 KiB.", 422);
          else {
            const fileId = id("fil");
            const now = new Date().toISOString();
            const digest = await sha256(content);
            try {
              await env.DB.prepare("INSERT INTO files (id,vault_id,path,name,kind,mime_type,size_bytes,sha256,content,created_at,updated_at) VALUES (?,?,?,?,'file','text/markdown',?,?,?,?,?)")
                .bind(fileId, notesMatch[1], path, name, new TextEncoder().encode(content).length, digest, content, now, now).run();
              response = json({ data: { id: fileId, vault_id: notesMatch[1], path, content, content_sha256: digest, revision: 1, created_at: now, updated_at: now } }, 201);
            } catch { response = error("conflict", "A note with that title already exists in this vault.", 409); }
          }
        }
      } else if (/^\/api\/v1\/notes\/[^/]+\/meta$/.test(url.pathname) && request.method === "PATCH") {
        const checked = await requireMutation(request, env);
        if (checked.response) response = checked.response;
        else {
          const noteId = url.pathname.split("/")[4]!;
          const body = await bodyJson(request);
          const sets: string[] = [];
          const values: (string | number)[] = [];
          let valid = !!body && (body.color !== undefined || body.lock !== undefined || body.folder !== undefined || body.sort !== undefined);
          if (body?.folder !== undefined) {
            if (typeof body.folder === "string" && body.folder.length <= 40) { sets.push("note_folder=?"); values.push(body.folder.trim()); }
            else valid = false;
          }
          if (body?.sort !== undefined) {
            if (Number.isSafeInteger(body.sort) && (body.sort as number) >= 0) { sets.push("note_sort=?"); values.push(body.sort as number); }
            else valid = false;
          }
          if (body?.color !== undefined) {
            if (typeof body.color === "string" && /^[a-z]{0,16}$/.test(body.color)) { sets.push("note_color=?"); values.push(body.color); }
            else valid = false;
          }
          if (body?.lock !== undefined) {
            const lock = body.lock as { salt?: unknown; hash?: unknown } | null;
            if (lock === null) { sets.push("note_lock_salt=?", "note_lock_hash=?"); values.push("", ""); }
            else if (typeof lock?.salt === "string" && /^[A-Za-z0-9-]{1,64}$/.test(lock.salt) && typeof lock.hash === "string" && /^[0-9a-f]{64}$/.test(lock.hash)) {
              sets.push("note_lock_salt=?", "note_lock_hash=?"); values.push(lock.salt, lock.hash);
            } else valid = false;
          }
          if (!valid) response = error("validation_failed", "Send a colour name, a lock, a folder or a position.", 422);
          else {
            // updated_at is left alone: a colour, lock or folder is not an edit to the note.
            const result = await env.DB.prepare(`UPDATE files SET ${sets.join(",")} WHERE id=? AND kind='file' AND lower(name) LIKE '%.md' AND deleted_at IS NULL AND vault_id IN (SELECT id FROM vaults WHERE user_id=? AND deleted_at IS NULL)`)
              .bind(...values, noteId, checked.session.user_id).run();
            response = result.meta.changes ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } }) : error("not_found", "Note not found.", 404);
          }
        }
      } else if (/^\/api\/v1\/notes\/[^/]+\/vault$/.test(url.pathname) && request.method === "PATCH") {
        const checked = await requireMutation(request, env);
        if (checked.response) response = checked.response;
        else {
          const noteId = url.pathname.split("/")[4]!;
          const userId = checked.session.user_id;
          const body = await bodyJson(request);
          const vaultId = typeof body?.vault_id === "string" ? body.vault_id : "";
          const owned = "id=? AND kind='file' AND lower(name) LIKE '%.md' AND deleted_at IS NULL AND vault_id IN (SELECT id FROM vaults WHERE user_id=? AND deleted_at IS NULL)";
          const note = await env.DB.prepare(`SELECT name FROM files WHERE ${owned}`).bind(noteId, userId).first<{ name: string }>();
          const vault = vaultId ? await env.DB.prepare("SELECT id FROM vaults WHERE id=? AND user_id=? AND deleted_at IS NULL").bind(vaultId, userId).first() : null;
          if (!vaultId) response = error("validation_failed", "Send the vault to move the note to.", 422);
          else if (!note) response = error("not_found", "Note not found.", 404);
          else if (!vault) response = error("not_found", "Vault not found.", 404);
          else {
            const taken = error("conflict", "A note with that title already exists in this vault.", 409);
            // One statement, so a title cannot be taken between the check and the move. updated_at is left alone.
            // Folder and position belong to the old vault. "" and 0 mean cleared; NULL would let another device send its old copy back.
            const move = (place: string) => env.DB.prepare(`UPDATE files SET vault_id=?${place} WHERE ${owned} AND NOT EXISTS (SELECT 1 FROM files o WHERE o.vault_id=? AND o.id<>? AND o.deleted_at IS NULL AND lower(o.name)=lower(?))`)
              .bind(vaultId, noteId, userId, vaultId, noteId, note.name).run();
            try {
              const result = await move(",note_folder='',note_sort=0").catch((e) => {
                if (!String(e).includes("no such column")) throw e;
                return move("");
              });
              response = result.meta.changes ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } }) : taken;
            } catch (e) {
              if (!String(e).includes("UNIQUE")) throw e;
              response = taken;
            }
          }
        }
      } else if (url.pathname.startsWith("/api/v1/notes/") && (request.method === "PATCH" || request.method === "DELETE")) {
        const checked = await requireMutation(request, env);
        if (checked.response) response = checked.response;
        else {
          const noteId = url.pathname.slice("/api/v1/notes/".length);
          const now = new Date().toISOString();
          const owned = "id=? AND kind='file' AND lower(name) LIKE '%.md' AND deleted_at IS NULL AND vault_id IN (SELECT id FROM vaults WHERE user_id=? AND deleted_at IS NULL)";
          if (request.method === "DELETE") {
            // Soft delete; move the path aside so the title can be reused.
            const result = await env.DB.prepare(`UPDATE files SET trashed_path=path, path='/.trash/'||id, deleted_at=?, updated_at=? WHERE ${owned}`)
              .bind(now, now, noteId, checked.session.user_id).run();
            if (result.meta.changes) {
              const row = await env.DB.prepare("SELECT config_json FROM homepage_config WHERE user_id=?").bind(checked.session.user_id).first<{ config_json: string }>();
              if (row) await env.DB.prepare("UPDATE homepage_config SET config_json=?,updated_at=? WHERE user_id=?")
                .bind(JSON.stringify(withoutNote(JSON.parse(row.config_json), noteId)), now, checked.session.user_id).run();
            }
            response = result.meta.changes ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } }) : error("not_found", "Note not found.", 404);
          } else {
            const body = await bodyJson(request);
            const content = typeof body?.content === "string" ? body.content : null;
            const size = content === null ? 0 : new TextEncoder().encode(content).length;
            // `path` is optional and renames the note; it follows the same rules as on create.
            const path = typeof body?.path === "string" ? body.path : null;
            const name = path === null ? null : path.slice(1);
            if (content === null || size > 524288) response = error("invalid_request", "Note content is missing or larger than 512 KiB.", 400);
            else if (path !== null && (path.length > 1024 || !/^\/[^/]+\.md$/i.test(path))) response = error("validation_failed", "Use a root-level .md path.", 422);
            else {
              try {
                const result = await env.DB.prepare(`UPDATE files SET content=?, size_bytes=?, sha256=?, path=COALESCE(?,path), name=COALESCE(?,name), current_version=current_version+1, updated_at=? WHERE ${owned}`)
                  .bind(content, size, await sha256(content), path, name, now, noteId, checked.session.user_id).run();
                response = result.meta.changes ? json({ data: { id: noteId, content, updated_at: now, ...(path === null ? {} : { path }) } }) : error("not_found", "Note not found.", 404);
              } catch { response = error("conflict", "A note with that title already exists in this vault.", 409); }
            }
          }
        }
      } else if (url.pathname.startsWith("/api/")) {
        response = error("not_implemented", "This API route is not available yet.", 501);
      } else response = error("not_found", "Route not found.", 404);
      }
    }
    const changed = url.pathname.match(/^\/api\/v1\/(vaults|notes|projects|bookmarks|collections|homepage|theme)(?:\/([^/]+))?/);
    if (changed && response.ok && ["POST", "PATCH", "DELETE"].includes(request.method)) {
      const session = await currentSession(request, env);
      const verb = request.method === "POST" ? "created" : request.method === "PATCH" ? "updated" : "deleted";
      // Guest additions are recorded once, by the gate below.
      if (session && !session.guest) await recordActivity(env, session.user_id, `${changed[1]}.${verb}`, changed[1], changed[2] ?? null);
    }
    const headers = new Headers(response.headers);
    cors.forEach((value, key) => headers.set(key, value));
    headers.set("x-api-version", "1");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};

export default {
  scheduled: app.scheduled,
  async fetch(request: Request, env: Env, ctx?: Context): Promise<Response> {
    try {
      // The one gate for guests, ahead of every route: deny unless the call is listed.
      const url = new URL(request.url);
      // Only guest cookies are looked up here, so the owner's requests cost no extra query.
      const session = request.method !== "OPTIONS" && getCookie(request, COOKIE)?.startsWith(GUEST_PREFIX) ? await currentSession(request, env) : null;
      if (!session?.guest) return await app.fetch(request, env, ctx);
      const area = guestArea(request.method, url.pathname, session.guest.sections);
      if (!area) {
        const origin = request.headers.get("Origin");
        return error("guest_forbidden", "Your temporary password does not allow this.", 403, origin && allowedOrigins(env).includes(origin)
          ? { "access-control-allow-origin": origin, "access-control-allow-credentials": "true", vary: "Origin" } : {});
      }
      const response = await app.fetch(request, env, ctx);
      if (area !== "always" && request.method === "POST" && response.ok) await recordActivity(env, session.user_id, "guest.added", area, session.guest.pass_id);
      return response;
    }
    catch {
      // Internal errors can carry SQL or provider detail, so none of it leaves.
      const origin = request.headers.get("Origin");
      return error("internal_error", "Something went wrong. Try again.", 500, origin && allowedOrigins(env).includes(origin)
        ? { "access-control-allow-origin": origin, "access-control-allow-credentials": "true", vary: "Origin" } : {});
    }
  },
};
