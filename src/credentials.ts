/** Provider keys entered in the dashboard: encrypted with AES-GCM, write-only. */
import type { Env } from "./index";

export const NAMES = ["CF_API_TOKEN", "CF_ACCOUNT_ID", "RENDER_API_KEY", "RENDER_SERVICE_ID", "VERCEL_TOKEN", "VERCEL_PROJECT_ID", "VERCEL_TEAM_ID"] as const;
export type Name = (typeof NAMES)[number];

const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const text = (data: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(data)));

async function key(secret: string | undefined) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}
// Binds each ciphertext to its owner and name, so rows cannot be swapped.
const params = (userId: string, name: string, iv: Uint8Array) => ({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(`${userId}:${name}`) });

export async function seal(env: Env, userId: string, name: string, value: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(params(userId, name, iv), await key(env.SECRETS_KEY), new TextEncoder().encode(value));
  return { iv: text(iv), ciphertext: text(sealed) };
}
export async function unseal(env: Env, userId: string, name: string, iv: string, ciphertext: string) {
  const open = async (secret?: string) => new TextDecoder().decode(await crypto.subtle.decrypt(params(userId, name, bytes(iv)), await key(secret), bytes(ciphertext)));
  try { return await open(env.SECRETS_KEY); }
  catch (e) { if (!env.SECRETS_KEY_PREVIOUS) throw e; return open(env.SECRETS_KEY_PREVIOUS); }
}

export async function saveCredential(env: Env, userId: string, name: Name, value: string) {
  if (!value) {
    await env.DB.prepare("DELETE FROM provider_credentials WHERE user_id=? AND name=?").bind(userId, name).run();
    return;
  }
  const { iv, ciphertext } = await seal(env, userId, name, value);
  await env.DB.prepare("INSERT INTO provider_credentials (user_id,name,iv,ciphertext,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(user_id,name) DO UPDATE SET iv=excluded.iv, ciphertext=excluded.ciphertext, updated_at=excluded.updated_at")
    .bind(userId, name, iv, ciphertext, new Date().toISOString()).run();
}

/** Worker env with dashboard-saved keys layered on top. */
export async function withCredentials(env: Env, userId: string): Promise<Env> {
  if (!env.SECRETS_KEY) return env;
  const merged: Env = { ...env };
  const rows = (await env.DB.prepare("SELECT name,iv,ciphertext FROM provider_credentials WHERE user_id=?").bind(userId).all<{ name: Name; iv: string; ciphertext: string }>()).results;
  for (const row of rows) {
    try {
      merged[row.name] = await unseal(env, userId, row.name, row.iv, row.ciphertext);
    } catch { /* SECRETS_KEY changed: the key has to be entered again */ }
  }
  return merged;
}

/** Which names are set. Values are never returned. */
export async function credentialStatus(env: Env, userId: string) {
  const rows = (await env.DB.prepare("SELECT name FROM provider_credentials WHERE user_id=?").bind(userId).all<{ name: string }>()).results;
  const saved = new Set(rows.map((r) => r.name));
  return { ready: Boolean(env.SECRETS_KEY), fields: NAMES.map((name) => ({ name, source: saved.has(name) ? "dashboard" : env[name] ? "worker" : null })) };
}
