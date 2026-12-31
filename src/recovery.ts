/** Forgotten-password recovery: an emailed link (Resend), or a one-time code if email is unavailable. */
import { recordActivity } from "./owner";
import { hit } from "./security";
import { revokeGuestPasses } from "./guest";
import { bodyJson, currentSession, error, id, json, passwordHash, requireMutation, sha256, toB64, verifyPassword, type Env } from "./index";

const LINK_MINUTES = 15;
export type Context = { waitUntil(work: Promise<unknown>): void };

const COUNT = 8;
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 symbols, without the look-alikes I, O, 0 and 1
const now = () => new Date().toISOString();
const configured = (env: Env) => !!env.PASSWORD_PEPPER && env.PASSWORD_PEPPER.length >= 32;
const unconfigured = () => error("server_not_configured", "Authentication is not configured.", 503);
const slow = () => error("rate_limited", "Too many attempts. Try again in 15 minutes.", 429, { "retry-after": "900" });
const normalise = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
const codeHash = (env: Env, code: string) => sha256(`${env.PASSWORD_PEPPER}:recovery:${normalise(code)}`);

/** 16 random symbols (80 bits), in groups of four. */
export function newCode() {
  const symbols = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => LETTERS[b & 31]).join("");
  return symbols.match(/.{4}/g)!.join("-");
}

const originAllowed = (env: Env, origin: string | null): origin is string => !!origin && (env.ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).includes(origin);
const noContent = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
const resetHash = (env: Env, token: string) => sha256(`${env.PASSWORD_PEPPER}:reset:${token}`);

async function hashed(env: Env, password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2_sha256$100000$${toB64(salt)}$${await passwordHash(password, salt, env.PASSWORD_PEPPER!)}`;
}

/** Saves the new password, ends every session and cancels any reset link still out. */
async function setPassword(env: Env, userId: string, username: string, ip: string, hash: string) {
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash=?, updated_at=? WHERE id=?").bind(hash, now(), userId),
    env.DB.prepare("UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL").bind(now(), userId),
    env.DB.prepare("DELETE FROM password_resets WHERE user_id=?").bind(userId),
    ...revokeGuestPasses(env, userId),
  ]);
  // Lift the sign-in lock that wrong guesses from this address may have set.
  const key = await sha256(`${env.PASSWORD_PEPPER}:${username.toLowerCase()}:${ip}`);
  await env.DB.prepare("DELETE FROM login_attempts WHERE key IN (?,?)").bind(key, await sha256(`login-try:${key}`)).run();
  await recordActivity(env, userId, "password.recovered");
}

async function sendLink(env: Env, userId: string, origin: string) {
  // Caps what a stranger can send to the inbox, and keeps within the free email quota.
  if (await hit(env, `reset-mail:${userId}`, 60 * 60_000) > 5) return;
  const token = toB64(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare("DELETE FROM password_resets WHERE expires_at<?").bind(now()).run();
  await env.DB.prepare("INSERT INTO password_resets (token_hash,user_id,expires_at) VALUES (?,?,?)")
    .bind(await resetHash(env, token), userId, new Date(Date.now() + LINK_MINUTES * 60_000).toISOString()).run();
  // The token sits after #, which browsers never send to a server, so it stays out of access logs.
  const link = `${origin}/login#reset=${token}`;
  const sent = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: env.MAIL_FROM || "Offorodo Space <onboarding@resend.dev>", to: [env.RECOVERY_EMAIL], subject: "Reset your Offorodo Space password",
      text: `Open this link to choose a new password. It works once and expires in ${LINK_MINUTES} minutes.\n\n${link}\n\nIf you did not ask for this, ignore this email. Your password has not changed.`,
    }),
  });
  if (!sent.ok) console.error("reset email failed", sent.status, (await sent.text()).slice(0, 200));
}

/** Signed out. Answers the same whether or not the username exists, and sends only to RECOVERY_EMAIL. */
export async function forgot(request: Request, env: Env, ctx?: Context) {
  if (!configured(env)) return unconfigured();
  if (!env.RESEND_API_KEY || !env.RECOVERY_EMAIL) return error("server_not_configured", "Email reset is not set up. Use a recovery code.", 503);
  const origin = request.headers.get("Origin");
  if (!originAllowed(env, origin)) return error("origin_not_allowed", "This request origin is not allowed.", 403);
  if (await hit(env, `forgot-ip:${request.headers.get("CF-Connecting-IP") ?? "unknown"}`, 15 * 60_000) > 5) return slow();
  const body = await bodyJson(request);
  const username = typeof body?.username === "string" ? body.username.trim() : "";
  if (!username || username.length > 64) return error("validation_failed", "Enter your username.", 422);
  const user = await env.DB.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE AND status='active' AND role='owner'").bind(username).first<{ id: string }>();
  if (user) {
    const work = sendLink(env, user.id, origin).catch((e) => console.error("reset email failed", String(e)));
    // Sent after the reply, so the response time does not say whether the username exists.
    if (ctx) ctx.waitUntil(work); else await work;
  }
  return noContent();
}

/** Signed out: the token from an emailed link sets a new password. */
async function reset(request: Request, env: Env) {
  if (!configured(env)) return unconfigured();
  if (!originAllowed(env, request.headers.get("Origin"))) return error("origin_not_allowed", "This request origin is not allowed.", 403);
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (await hit(env, `recover-ip:${ip}`, 15 * 60_000) > 10) return slow();
  const body = await bodyJson(request);
  const token = typeof body?.token === "string" ? body.token : "";
  const next = typeof body?.new_password === "string" ? body.new_password : "";
  if (!token || token.length > 100) return error("validation_failed", "This reset link is not valid.", 422);
  if (next.length < 14 || next.length > 1024) return error("validation_failed", "The new password needs at least 14 characters.", 422);
  const hash = await hashed(env, next);
  // Spending the link is one statement, so two requests cannot both use it.
  const spent = await env.DB.prepare("UPDATE password_resets SET used_at=? WHERE token_hash=? AND used_at IS NULL AND expires_at>? RETURNING user_id")
    .bind(now(), await resetHash(env, token), now()).first<{ user_id: string }>();
  if (!spent) return error("invalid_credentials", "This reset link has expired or was already used. Ask for a new one.", 401);
  const user = await env.DB.prepare("SELECT username FROM users WHERE id=? AND status='active'").bind(spent.user_id).first<{ username: string }>();
  if (!user) return error("invalid_credentials", "This reset link is not valid.", 401);
  await setPassword(env, spent.user_id, user.username, ip, hash);
  return noContent();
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
  if (!originAllowed(env, origin)) return error("origin_not_allowed", "This request origin is not allowed.", 403);
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (await hit(env, `recover-ip:${ip}`, 15 * 60_000) > 10) return slow();

  const body = await bodyJson(request);
  const username = typeof body?.username === "string" ? body.username.trim() : "";
  const code = typeof body?.code === "string" ? body.code : "";
  const next = typeof body?.new_password === "string" ? body.new_password : "";
  if (!username || username.length > 64 || !code || code.length > 64) return error("validation_failed", "Enter your username and a recovery code.", 422);
  if (next.length < 14 || next.length > 1024) return error("validation_failed", "The new password needs at least 14 characters.", 422);

  // Hashed before the lookup, so a wrong username takes as long as a right one.
  const hash = await hashed(env, next);
  const user = await env.DB.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE AND status='active'").bind(username).first<{ id: string }>();
  // Spending the code is one statement, so two requests cannot both use it.
  const spent = user && await env.DB.prepare("UPDATE recovery_codes SET used_at=? WHERE user_id=? AND code_hash=? AND used_at IS NULL")
    .bind(now(), user.id, await codeHash(env, code)).run();
  if (!user || !spent?.meta.changes) return error("invalid_credentials", "That username and recovery code do not match.", 401);

  await setPassword(env, user.id, username, ip, hash);
  return noContent();
}

export async function recoveryRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname === "/api/v1/auth/recovery-codes") return request.method === "GET" ? status(request, env) : request.method === "POST" ? create(request, env) : null;
  if (url.pathname === "/api/v1/auth/recover" && request.method === "POST") return recover(request, env);
  if (url.pathname === "/api/v1/auth/reset" && request.method === "POST") return reset(request, env);
  return null;
}
