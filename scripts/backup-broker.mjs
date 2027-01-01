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
  const url = new URL("/api/internal/backup/" + path.replace(/^\\//, ""), BASE);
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
export async function brokerBytes(path, method, data, contentType = "application/octet-stream") {
  const response = await broker(path, { method, headers: { "content-type": contentType }, body: method === "GET" ? undefined : data });
  return method === "GET" ? Buffer.from(await response.arrayBuffer()) : response.json();
}
