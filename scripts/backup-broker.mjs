const BASE = process.env.BACKUP_BROKER_URL;
let cachedToken;
let tokenExpiresAt = 0;

async function oidcToken() {
  if (cachedToken && Date.now() < tokenExpiresAt - 30_000) return cachedToken;
  const endpoint = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!endpoint || !requestToken) throw new Error("GitHub Actions OIDC is not available.");
  const url = new URL(endpoint);
  url.searchParams.set("audience", "offorodo-backup");
  const response = await fetch(url, { headers: { authorization: "Bearer " + requestToken } });
  if (!response.ok) throw new Error("Could not obtain GitHub Actions identity.");
  const body = await response.json();
  if (typeof body.value !== "string") throw new Error("GitHub Actions identity response was invalid.");
  cachedToken = body.value;
  tokenExpiresAt = Date.now() + 4 * 60_000;
  return cachedToken;
}

export async function broker(path, init = {}) {
  if (!BASE) throw new Error("BACKUP_BROKER_URL is not configured.");
  const token = await oidcToken();
  const url = new URL("/api/internal/backup/" + path, BASE);
  const headers = new Headers(init.headers || {});
  headers.set("authorization", "Bearer " + token);
  const response = await fetch(url, { ...init, headers });
  if (!response.ok) throw new Error("Backup broker request failed (" + response.status + ").");
  return response;
}
export async function brokerJson(path, body) {
  const response = await broker(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  return response.json();
}
// Kept under the 100 MB request body limit. The override exists for tests.
const CHUNK = Number(process.env.BACKUP_CHUNK_BYTES) || 90 * 1024 * 1024;
const prefix = () => process.env.BACKUP_WORKFLOW === "restore" ? "restore/" : "";
const chunks = (data) => Array.from({ length: Math.max(1, Math.ceil(data.length / CHUNK)) }, (_, i) => data.subarray(i * CHUNK, (i + 1) * CHUNK));

export async function koofrUpload(path, data) {
  const headers = { "content-type": "application/octet-stream" };
  if (data.length <= CHUNK) return broker(prefix() + "koofr?path=" + encodeURIComponent(path), { method: "PUT", headers, body: data });
  const upload = crypto.randomUUID(), parts = chunks(data);
  for (const [index, part] of parts.entries()) await broker(`${prefix()}koofr-part?upload=${upload}&index=${index}`, { method: "PUT", headers, body: part });
  await brokerJson(prefix() + "koofr-assemble", { upload, parts: parts.length, size: data.length, path });
}

// Blob multipart parts must be at least 5 MB, and the Worker holds each one in memory.
const BLOB_PART = Number(process.env.BACKUP_CHUNK_BYTES) || 8 * 1024 * 1024;
export async function blobUpload(pathname, data, type) {
  if (data.length <= CHUNK) return brokerBytes("restore/blob?pathname=" + encodeURIComponent(pathname), "PUT", data, type);
  const query = (extra) => "restore/blob-multipart?" + new URLSearchParams({ pathname, type, ...extra });
  const { key, uploadId } = await (await broker(query({ action: "create" }), { method: "POST" })).json();
  const parts = [];
  for (let i = 0; i * BLOB_PART < data.length; i++) {
    const response = await broker(query({ action: "part", key, uploadId, number: String(i + 1) }), { method: "PUT", body: data.subarray(i * BLOB_PART, (i + 1) * BLOB_PART) });
    parts.push(await response.json());
  }
  await broker(query({ action: "complete", key, uploadId }), { method: "POST", body: JSON.stringify({ parts }) });
}
export async function brokerBytes(path, method, data, contentType = "application/octet-stream") {
  const response = await broker(path, { method, headers: { "content-type": contentType }, body: method === "GET" ? undefined : data });
  return method === "GET" ? Buffer.from(await response.arrayBuffer()) : response.json();
}
