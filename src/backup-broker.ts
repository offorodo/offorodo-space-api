import type { Env } from "./index";

const AUDIENCE = "offorodo-backup";
const REPOSITORY = "offorodo/offorodo-space-api";
const REF = "refs/heads/main";
const D1_ID = "647dd69b-6929-4083-9564-dd2e006d27cb";
const CF_API = "https://api.cloudflare.com/client/v4";
const KOofr = "https://app.koofr.net/dav/Koofr";
const RESTORE_NAME = /^offorodo-restore-[0-9]{14}$/;
const FOLDER = /^Offorodo(\/backups(\/(daily|weekly|monthly))?)?$/;
const TIER = /^Offorodo\/backups\/(daily|weekly|monthly)$/;
const ARCHIVE = /^Offorodo\/backups\/(daily|weekly|monthly)\/offorodo-[\w-]+\.tar\.gz(\.sha256)?$/;
const LIBRARY = /^koofr\/[0-9a-f-]{36}(\.[a-z0-9]{1,8})?$/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// The only Blob paths a restore creates (see scripts/backup.mjs).
const RESTORED_BLOB = new RegExp(`^(articles/[A-Za-z0-9_-]+/${UUID}\\.txt|library/${UUID}/file(\\.[A-Za-z0-9]{1,8})?|restored/${UUID}/[A-Za-z0-9_.-]+)$`);

/** Each workflow gets only the operations its script performs, so neither can damage what the other protects. */
function koofrAllowed(workflow: "backup" | "restore", method: string, path: string) {
  if (workflow === "backup") {
    if (method === "GET") return LIBRARY.test(path) || ARCHIVE.test(path);
    if (method === "PUT" || method === "DELETE") return ARCHIVE.test(path);
    if (method === "MKCOL") return FOLDER.test(path);
    return method === "PROPFIND" && TIER.test(path);
  }
  if (method === "GET") return ARCHIVE.test(path) || LIBRARY.test(path);
  return method === "PUT" && LIBRARY.test(path);
}

let jwksCache: { keys: JsonWebKey[]; expiresAt: number } | null = null;
const b64url = (value: string) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=")), c => c.charCodeAt(0));
const decode = (value: string) => JSON.parse(new TextDecoder().decode(b64url(value))) as Record<string, unknown>;

async function verifyGitHubToken(request: Request, workflow: "backup" | "restore") {
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return false;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const header = decode(parts[0]);
    const claims = decode(parts[1]);
    const now = Math.floor(Date.now() / 1000);
    if (header.alg !== "RS256" || typeof header.kid !== "string") return false;
    if (claims.iss !== "https://token.actions.githubusercontent.com" || claims.aud !== AUDIENCE) return false;
    if (claims.repository !== REPOSITORY || claims.ref !== REF) return false;
    if (claims.workflow_ref !== `${REPOSITORY}/.github/workflows/${workflow}.yml@${REF}`) return false;
    const events = workflow === "backup" ? ["workflow_dispatch", "schedule"] : ["workflow_dispatch"];
    if (!events.includes(String(claims.event_name))) return false;
    if (typeof claims.exp !== "number" || claims.exp <= now || typeof claims.iat !== "number" || claims.iat > now + 30 || now - claims.iat > 300) return false;
    if (typeof claims.nbf === "number" && claims.nbf > now + 30) return false;
    if (!jwksCache || jwksCache.expiresAt <= now) {
      const jwksResponse = await fetch("https://token.actions.githubusercontent.com/.well-known/jwks");
      if (!jwksResponse.ok) return false;
      const jwks = await jwksResponse.json() as { keys?: JsonWebKey[] };
      if (!Array.isArray(jwks.keys) || !jwks.keys.length) return false;
      jwksCache = { keys: jwks.keys, expiresAt: now + 3600 };
    }
    const jwk = jwksCache.keys.find(key => (key as JsonWebKey & { kid?: string }).kid === header.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  } catch { return false; }
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}
function fail(status = 502) { return json({ error: "backup_operation_failed" }, status); }
function safePath(value: string | null) {
  if (!value || value.length > 512 || value.includes("..") || value.startsWith("/") || value.includes("\\") || /[\u0000-\u001f]/.test(value)) return null;
  return value;
}
async function cf(env: Env, path: string, init: RequestInit = {}) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) throw new Error("not_configured");
  return fetch(CF_API + path, { ...init, headers: { authorization: "Bearer " + env.CF_API_TOKEN, ...(init.body instanceof FormData ? {} : { "content-type": "application/json" }), ...init.headers } });
}
async function blob(env: Env, pathname: string, method: "GET" | "PUT", request: Request) {
  if (!env.BLOB_READ_WRITE_TOKEN) return fail(503);
  const { get, put } = await import("@vercel/blob");
  if (method === "GET") {
    const result = await get(pathname, { access: "private", token: env.BLOB_READ_WRITE_TOKEN, useCache: false });
    if (!result?.stream) return fail(404);
    return new Response(result.stream, { headers: { "content-type": result.blob.contentType || "application/octet-stream", "cache-control": "no-store" } });
  }
  if (!request.body) return fail(400);
  const result = await put(pathname, request.body, { access: "private", token: env.BLOB_READ_WRITE_TOKEN, addRandomSuffix: false, allowOverwrite: false, contentType: request.headers.get("content-type") || "application/octet-stream" });
  return json({ pathname: result.pathname, uploaded: true });
}

export async function backupBrokerRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (!url.pathname.startsWith("/api/internal/backup/")) return null;
  const workflow = url.pathname.includes("/restore/") ? "restore" : "backup";
  if (!await verifyGitHubToken(request, workflow)) return fail(401);
  try {
    const path = url.pathname.slice("/api/internal/backup/".length);
    if (path === "d1/export" && request.method === "POST") {
      const body = await request.json().catch(() => ({})) as { bookmark?: string };
      const response = await cf(env, `/accounts/${env.CF_ACCOUNT_ID}/d1/database/${D1_ID}/export`, { method: "POST", body: JSON.stringify({ output_format: "polling", ...(body.bookmark ? { current_bookmark: body.bookmark } : {}) }) });
      const data = await response.json() as { success?: boolean; result?: { status?: string; at_bookmark?: string; result?: { signed_url?: string }; error?: string } };
      if (!response.ok || !data.success) return fail();
      if (data.result?.status === "error") return fail(502);
      if (data.result?.status === "complete" && data.result.result?.signed_url) return json({ status: "complete", signed_url: data.result.result.signed_url });
      if (!data.result?.at_bookmark) return fail();
      return json({ status: "active", bookmark: data.result.at_bookmark }, 202);
    }
    if (path === "restore/d1/create" && request.method === "POST") {
      const body = await request.json() as { name?: string };
      if (!body.name || !RESTORE_NAME.test(body.name)) return fail(400);
      const response = await cf(env, `/accounts/${env.CF_ACCOUNT_ID}/d1/database`, { method: "POST", body: JSON.stringify({ name: body.name }) });
      const data = await response.json() as { success?: boolean; result?: { uuid?: string; name?: string } };
      return response.ok && data.success && data.result?.uuid ? json({ database_id: data.result.uuid, database_name: data.result.name }) : fail();
    }
    if (path === "restore/d1/import" && request.method === "POST") {
      const body = await request.json() as { database_id?: string; action?: string; etag?: string; filename?: string; bookmark?: string };
      const action = body.action;
      if (!body.database_id || !/^[0-9a-f-]{36}$/.test(body.database_id) || (action !== "init" && action !== "ingest" && action !== "poll")) return fail(400);
      // An import replaces data, so the target must be a recovery database and never the live one.
      if (body.database_id === D1_ID) return fail(403);
      const found = await cf(env, `/accounts/${env.CF_ACCOUNT_ID}/d1/database/${body.database_id}`);
      const target = await found.json() as { success?: boolean; result?: { name?: string } };
      if (!found.ok || !target.success) return fail();
      if (!RESTORE_NAME.test(target.result?.name ?? "")) return fail(403);
      const payload: Record<string, string> = { action };
      if (body.action === "init" && body.etag && /^[a-f0-9]{32}$/.test(body.etag)) payload.etag = body.etag;
      else if (body.action === "ingest" && body.etag && body.filename) { payload.etag = body.etag; payload.filename = body.filename; }
      else if (body.action === "poll" && body.bookmark) payload.current_bookmark = body.bookmark;
      else return fail(400);
      const response = await cf(env, `/accounts/${env.CF_ACCOUNT_ID}/d1/database/${body.database_id}/import`, { method: "POST", body: JSON.stringify(payload) });
      const data = await response.json() as { success?: boolean; result?: Record<string, unknown> };
      return response.ok && data.success ? json(data.result) : fail();
    }
    if (["koofr", "restore/koofr"].includes(path) && ["GET", "PUT", "DELETE", "PROPFIND", "MKCOL"].includes(request.method)) {
      if (!env.KOOFR_USER || !env.KOOFR_APP_PASSWORD) return fail(503);
      const pathname = safePath(url.searchParams.get("path"));
      if (!pathname || !koofrAllowed(workflow, request.method, pathname)) return fail(400);
      const remote = pathname.startsWith("koofr/") ? `${KOofr}/Offorodo/library/${pathname.slice(6)}` : `${KOofr}/${pathname}`;
      // WebDAV PUT replaces silently, so a restore first proves the destination is free.
      if (workflow === "restore" && request.method === "PUT") {
        const existing = await fetch(remote, { method: "HEAD", headers: { authorization: "Basic " + btoa(env.KOOFR_USER + ":" + env.KOOFR_APP_PASSWORD) } });
        if (existing.status !== 404) return fail(existing.ok ? 409 : 502);
      }
      const response = await fetch(remote, { method: request.method, headers: { authorization: "Basic " + btoa(env.KOOFR_USER + ":" + env.KOOFR_APP_PASSWORD), ...(request.method === "PROPFIND" ? { depth: "1" } : {}), ...(request.method === "PUT" ? { "content-type": "application/octet-stream" } : {}) }, body: request.method === "PUT" ? request.body : undefined });
      if (!response.ok) return fail(response.status === 404 ? 404 : 502);
      return request.method === "GET" || request.method === "PROPFIND" ? new Response(response.body, { headers: { "content-type": response.headers.get("content-type") || "application/octet-stream", "cache-control": "no-store" } }) : json({ ok: true });
    }
    if (["blob", "restore/blob"].includes(path) && ["GET", "PUT"].includes(request.method)) {
      const pathname = safePath(url.searchParams.get("pathname"));
      if (!pathname || !/^(articles|library|restored)\/[A-Za-z0-9_./-]{1,480}$/.test(pathname)) return fail(400);
      if (request.method === "PUT" && (workflow !== "restore" || !RESTORED_BLOB.test(pathname))) return fail(403);
      return await blob(env, pathname, request.method as "GET" | "PUT", request);
    }
    return fail(404);
  } catch { return fail(502); }
}
