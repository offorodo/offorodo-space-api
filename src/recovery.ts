/** Forgotten-password recovery with one-time codes. No email service is needed. */
import { recordActivity } from "./owner";
import { hit } from "./security";
import { bodyJson, currentSession, error, id, json, passwordHash, requireMutation, sha256, toB64, verifyPassword, type Env } from "./index";

const COUNT = 8;
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 symbols, without the look-alikes I, O, 0 and 1
const now = () => new Date().toISOString();
const configured = (env: Env) => !!env.PASSWORD_PEPPER && env.PASSWORD_PEPPER.length >= 32;
const unconfigured = () => error("server_not_configured", "Authentication is not configured.", 503);
const slow = () => error("rate_limited", "Too many attempts. Try again in 15 minutes.", 429, { "retry-after": "900" });
const normalise = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
const codeHash = (env: Env, code: string) => sha256(`${env.PASSWORD_PEPPER}:recovery:${normalise(code)}`);

/** 16 random symbols (80 bits), in groups of four. */
function newCode() {
  const symbols = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => LETTERS[b & 31]).join("");
  return symbols.match(/.{4}/g)!.join("-");
}

async function status(request: Request, env: Env) {
  const session = await currentSession(request, env);
  if (!session) return error("unauthenticated", "Sign in to continue.", 401);
  const row = await env.DB.prepare("SELECT COUNT(*) AS remaining FROM recovery_codes WHERE user_id=? AND used_at IS NULL").bind(session.user_id).first<{ remaining: number }>();
  return json({ data: { remaining: row?.remaining ?? 0 } });
}

/** Makes a new set and retires the old one. The current password is required, so a stolen session cannot do it. */
async function create(request: Request, env: Env) {
  const checked = await requireMutation(request, env);
  if (checked.response) return checked.response;
  if (!configured(env)) return unconfigured();
  const userId = checked.session.user_id;
  const body = await bodyJson(request);
  const password = typeof body?.current_password === "string" ? body.current_password : "";
  if (!password || password.length > 1024) return error("validation_failed", "Enter your current password.", 422);
  if (await hit(env, `password:${userId}`, 15 * 60_000) > 10) return slow();
  const user = await env.DB.prepare("SELECT password_hash FROM users WHERE id=?").bind(userId).first<{ password_hash: string | null }>();
  if (!await verifyPassword(password, user?.password_hash ?? null, env.PASSWORD_PEPPER!)) return error("invalid_credentials", "The current password is incorrect.", 403);

  const codes = Array.from({ length: COUNT }, newCode);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM recovery_codes WHERE user_id=?").bind(userId),
    ...await Promise.all(codes.map(async (code) => env.DB.prepare("INSERT INTO recovery_codes (id,user_id,code_hash,created_at) VALUES (?,?,?,?)").bind(id("rec"), userId, await codeHash(env, code), now()))),
  ]);
  await recordActivity(env, userId, "password.recovery_codes_created");
  return json({ data: { codes } });
}

/** Signed out: one unused code sets a new password and ends every session. */
async function recover(request: Request, env: Env) {
  if (!configured(env)) return unconfigured();
  const origin = request.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim());
  if (!origin || !allowed.includes(origin)) return error("origin_not_allowed", "This request origin is not allowed.", 403);
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (await hit(env, `recover-ip:${ip}`, 15 * 60_000) > 10) return slow();

  const body = await bodyJson(request);
  const username = typeof body?.username === "string" ? body.username.trim() : "";
  const code = typeof body?.code === "string" ? body.code : "";
  const next = typeof body?.new_password === "string" ? body.new_password : "";
  if (!username || username.length > 64 || !code || code.length > 64) return error("validation_failed", "Enter your username and a recovery code.", 422);
  if (next.length < 14 || next.length > 1024) return error("validation_failed", "The new password needs at least 14 characters.", 422);

  // Hashed before the lookup, so a wrong username takes as long as a right one.
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = `pbkdf2_sha256$100000$${toB64(salt)}$${await passwordHash(next, salt, env.PASSWORD_PEPPER!)}`;
  const user = await env.DB.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE AND status='active'").bind(username).first<{ id: string }>();
  // Spending the code is one statement, so two requests cannot both use it.
  const spent = user && await env.DB.prepare("UPDATE recovery_codes SET used_at=? WHERE user_id=? AND code_hash=? AND used_at IS NULL")
    .bind(now(), user.id, await codeHash(env, code)).run();
  if (!user || !spent?.meta.changes) return error("invalid_credentials", "That username and recovery code do not match.", 401);

  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash=?, updated_at=? WHERE id=?").bind(hash, now(), user.id),
    env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL").bind(now(), user.id),
  ]);
  // Lift the sign-in lock that wrong guesses from this address may have set.
  const key = await sha256(`${env.PASSWORD_PEPPER}:${username.toLowerCase()}:${ip}`);
  await env.DB.prepare("DELETE FROM login_attempts WHERE key IN (?,?)").bind(key, await sha256(`login-try:${key}`)).run();
  await recordActivity(env, user.id, "password.recovered");
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

export async function recoveryRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname === "/api/v1/auth/recovery-codes") return request.method === "GET" ? status(request, env) : request.method === "POST" ? create(request, env) : null;
  if (url.pathname === "/api/v1/auth/recover" && request.method === "POST") return recover(request, env);
  return null;
}
