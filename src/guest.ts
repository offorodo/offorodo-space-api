/** Temporary guest passwords: what a guest may call, their sign-in, and the owner's controls. */
import { bodyJson, cookie, currentSession, error, id, json, passwordHash, randomToken, requireMutation, sha256, verifyPassword, type Env } from "./index";
import { recordActivity } from "./owner";
import { newCode } from "./recovery";
import { hit } from "./security";

export const SECTIONS = ["notes", "bookmarks", "projects", "collections", "reading", "library"] as const;
export type Section = (typeof SECTIONS)[number];
/** Guest tokens carry this prefix and are looked up in their own table. */
export const GUEST_PREFIX = "g.";

/**
 * Everything a guest session may call. Anything not listed here is refused with 403,
 * so a new route stays closed to guests until it is added. `:id` is one path segment.
 */
export const GUEST_ALLOWED: Record<"always" | Section, string[]> = {
  always: [
    "GET /health", "GET /api/v1/status",
    "GET /api/v1/auth/session", "POST /api/v1/auth/logout", "POST /api/v1/auth/login", "POST /api/v1/auth/guest",
    // Open to every visitor already.
    "GET /api/v1/public/theme", "GET /api/v1/public/homepage", "GET /api/v1/public/collections",
    "GET /api/v1/public/bookmarks", "GET /api/v1/public/projects", "GET /api/v1/public/library", "GET /api/v1/public/library/:id",
    // Checks publication or the Library section itself.
    "GET /api/v1/library/:id/content",
  ],
  notes: [
    "GET /api/v1/vaults", "POST /api/v1/vaults",
    "GET /api/v1/vaults/:id/notes", "POST /api/v1/vaults/:id/notes",
    "GET /api/v1/notes/:id", "GET /api/v1/notes/:id/marks",
  ],
  bookmarks: [
    "GET /api/v1/bookmarks", "POST /api/v1/bookmarks",
    "GET /api/v1/bookmark-vaults", "POST /api/v1/bookmark-vaults",
  ],
  projects: ["GET /api/v1/projects", "POST /api/v1/projects"],
  collections: [
    "GET /api/v1/collections", "POST /api/v1/collections",
    "GET /api/v1/collections/:id", "POST /api/v1/collections/:id/items",
  ],
  reading: [
    "GET /api/v1/reading/library", "GET /api/v1/reading/marks", "GET /api/v1/reading/folders", "GET /api/v1/reading/tags",
    "GET /api/v1/reading/bookmarks/:id", "GET /api/v1/reading/bookmarks/:id/content",
    "GET /api/v1/reading/bookmarks/:id/highlights", "GET /api/v1/reading/bookmarks/:id/annotations",
    "POST /api/v1/reading/save",
  ],
  library: ["GET /api/v1/library", "GET /api/v1/library/:id", "POST /api/v1/library"],
};

const compile = (rule: string) => new RegExp(`^${rule.replaceAll(":id", "[\\w-]+")}$`);
const RULES = Object.entries(GUEST_ALLOWED).map(([area, rules]) => [area, rules.map(compile)] as const);

/** The area that allows this call for a guest with these sections, or null when it is refused. */
export function guestArea(method: string, path: string, sections: readonly string[]): string | null {
  const call = `${method} ${path}`;
  return RULES.find(([area, rules]) => (area === "always" || sections.includes(area)) && rules.some((r) => r.test(call)))?.[0] ?? null;
}

export const parseSections = (value: unknown): Section[] => SECTIONS.filter((s) => Array.isArray(value) && value.includes(s));

/** A PIN-locked note stays closed to guests: no text, and no PIN hash to guess against. */
export function forGuest({ lock_salt: _, lock_hash, ...note }: Record<string, unknown>) {
  return lock_hash ? { ...note, ...("content" in note ? { content: "" } : {}), content_sha256: undefined, locked: true } : note;
}

/** Which section a collection item comes from. */
export const sectionOfItem: Record<string, Section> = { note: "notes", bookmark: "bookmarks", project: "projects" };

const MIN_MINUTES = 60, MAX_MINUTES = 30 * 24 * 60, MAX_ACTIVE = 20;
const now = () => new Date().toISOString();
const configured = (env: Env) => !!env.PASSWORD_PEPPER && env.PASSWORD_PEPPER.length >= 32;
const unconfigured = () => error("server_not_configured", "Authentication is not configured.", 503);
const slow = () => error("rate_limited", "Too many attempts. Try again in 15 minutes.", 429, { "retry-after": "900" });
const noContent = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });

/** Sign-in has no username, so the hash must be searchable: one salt for the deployment, plus the pepper. */
async function guestHash(env: Env, password: string) {
  const salt = new TextEncoder().encode(await sha256(`${env.PASSWORD_PEPPER}:guest-pass`));
  return passwordHash(password, salt, env.PASSWORD_PEPPER!);
}

/** Run whenever the owner's password changes. */
export const revokeGuestPasses = (env: Env, userId: string) => [
  env.DB.prepare("DELETE FROM guest_sessions WHERE pass_id IN (SELECT id FROM guest_passes WHERE user_id=?)").bind(userId),
  env.DB.prepare("UPDATE guest_passes SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL").bind(now(), userId),
];

async function signIn(request: Request, env: Env) {
  if (!configured(env)) return unconfigured();
  const origin = request.headers.get("Origin");
  if (!origin || !(env.ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).includes(origin)) return error("origin_not_allowed", "This request origin is not allowed.", 403);
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  // Per address, then across all addresses. Both count before any hashing is done.
  if (await hit(env, `guest-ip:${ip}`, 15 * 60_000) > 10 || await hit(env, "guest-all", 15 * 60_000) > 100) return slow();
  const body = await bodyJson(request);
  const password = typeof body?.password === "string" ? body.password : "";
  if (!password || password.length > 128) return error("validation_failed", "Enter the temporary password.", 422);

  const pass = await env.DB.prepare(`SELECT p.id, p.user_id, p.label, p.sections, p.expires_at FROM guest_passes p JOIN users u ON u.id=p.user_id
    WHERE p.password_hash=? AND p.revoked_at IS NULL AND p.expires_at>? AND u.status='active'`)
    .bind(await guestHash(env, password), now()).first<{ id: string; user_id: string; label: string; sections: string; expires_at: string }>();
  if (!pass) {
    await env.DB.prepare("INSERT INTO audit_events (id,user_id,action,metadata_json) VALUES (?,NULL,'auth.login_failed',?)").bind(id("evt"), JSON.stringify({ guest: true })).run();
    return error("invalid_credentials", "That temporary password is not valid or has expired.", 401);
  }
  const token = GUEST_PREFIX + randomToken(), csrf = randomToken(), sessionId = id("gst"), created = now();
  await env.DB.prepare("INSERT INTO guest_sessions (id,pass_id,token_hash,csrf_hash,csrf_token,created_at) VALUES (?,?,?,?,?,?)")
    .bind(sessionId, pass.id, await sha256(token), await sha256(csrf), csrf, created).run();
  await recordActivity(env, pass.user_id, "guest.signed_in", "guest_pass", pass.id);
  return json({ data: {
    session: { id: sessionId, expires_at: pass.expires_at, created_at: created },
    user: { id: "guest", username: "guest", role: "guest" }, csrf_token: csrf,
    guest: { label: pass.label, sections: parseSections(JSON.parse(pass.sections)) },
  } }, 200, { "set-cookie": cookie(token, Math.max(1, Math.floor((Date.parse(pass.expires_at) - Date.now()) / 1000))) });
}

async function create(request: Request, env: Env, userId: string) {
  if (!configured(env)) return unconfigured();
  const body = await bodyJson(request);
  const label = typeof body?.label === "string" ? body.label.trim() : "";
  const sections = parseSections(body?.sections);
  const minutes = body?.duration_minutes;
  const current = typeof body?.current_password === "string" ? body.current_password : "";
  const custom = body?.password === undefined ? null : body.password;
  if (!label || label.length > 80) return error("validation_failed", "Give it a label (80 characters maximum).", 422);
  if (!sections.length) return error("validation_failed", "Choose at least one section.", 422);
  if (!Number.isInteger(minutes) || (minutes as number) < MIN_MINUTES || (minutes as number) > MAX_MINUTES) return error("validation_failed", "Choose a duration from 1 hour to 30 days.", 422);
  if (custom !== null && (typeof custom !== "string" || custom.length < 12 || custom.length > 128)) return error("validation_failed", "Your own temporary password needs 12 to 128 characters.", 422);
  if (!current || current.length > 1024) return error("validation_failed", "Enter your current password.", 422);

  if (await hit(env, `password:${userId}`, 15 * 60_000) > 10) return slow();
  const user = await env.DB.prepare("SELECT password_hash FROM users WHERE id=?").bind(userId).first<{ password_hash: string | null }>();
  if (!await verifyPassword(current, user?.password_hash ?? null, env.PASSWORD_PEPPER!)) return error("invalid_credentials", "The current password is incorrect.", 403);
  if (custom === current) return error("validation_failed", "Do not reuse your own password.", 422);

  const active = await env.DB.prepare("SELECT COUNT(*) AS n FROM guest_passes WHERE user_id=? AND revoked_at IS NULL AND expires_at>?").bind(userId, now()).first<{ n: number }>();
  if ((active?.n ?? 0) >= MAX_ACTIVE) return error("conflict", `Cancel one first. ${MAX_ACTIVE} can be active at once.`, 409);
  const password = (custom as string | null) ?? newCode();
  const hash = await guestHash(env, password);
  if (await env.DB.prepare("SELECT 1 AS taken FROM guest_passes WHERE password_hash=? AND revoked_at IS NULL AND expires_at>?").bind(hash, now()).first()) {
    return error("conflict", "An active pass already uses that password. Choose another.", 409);
  }
  const pass = { id: id("gpw"), label, sections, created_at: now(), expires_at: new Date(Date.now() + (minutes as number) * 60_000).toISOString() };
  await env.DB.prepare("INSERT INTO guest_passes (id,user_id,label,password_hash,sections,created_at,expires_at) VALUES (?,?,?,?,?,?,?)")
    .bind(pass.id, userId, label, hash, JSON.stringify(sections), pass.created_at, pass.expires_at).run();
  await recordActivity(env, userId, "guest.pass_created", "guest_pass", pass.id);
  // A generated password is returned this once. A custom one is never echoed back.
  return json({ data: { ...pass, ...(custom === null ? { password } : {}) } }, 201);
}

export async function guestRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname === "/api/v1/auth/guest" && request.method === "POST") return signIn(request, env);
  const match = url.pathname.match(/^\/api\/v1\/auth\/guest-passes(?:\/([\w-]+))?$/);
  if (!match) return null;
  const passId = match[1];
  if (!(passId ? request.method === "DELETE" : request.method === "GET" || request.method === "POST")) return null;

  let session;
  if (request.method === "GET") {
    session = await currentSession(request, env);
    if (!session) return error("unauthenticated", "Sign in to continue.", 401);
  } else {
    const checked = await requireMutation(request, env);
    if (checked.response) return checked.response;
    session = checked.session;
  }
  if (session.role !== "owner") return error("forbidden", "Only the owner can manage temporary passwords.", 403);

  if (request.method === "POST") return create(request, env, session.user_id);
  if (request.method === "GET") {
    const rows = await env.DB.prepare("SELECT id,label,sections,created_at,expires_at FROM guest_passes WHERE user_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC")
      .bind(session.user_id, now()).all<{ sections: string }>();
    return json({ data: rows.results.map((row) => ({ ...row, sections: JSON.parse(row.sections) })) });
  }
  const result = await env.DB.prepare("UPDATE guest_passes SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL").bind(now(), passId, session.user_id).run();
  if (!result.meta.changes) return error("not_found", "Temporary password not found.", 404);
  await env.DB.prepare("DELETE FROM guest_sessions WHERE pass_id=?").bind(passId).run();
  await recordActivity(env, session.user_id, "guest.pass_cancelled", "guest_pass", passId);
  return noContent();
}
