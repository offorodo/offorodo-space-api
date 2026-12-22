export interface Env {
  DB: D1Database;
  ALLOWED_ORIGINS?: string;
}

const API_VERSION = "v1";

function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function corsHeaders(request: Request, env: Env): Headers {
  const headers = new Headers();
  const origin = request.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  if (origin && allowed.includes(origin)) {
    headers.set("access-control-allow-origin", origin);
    headers.set("vary", "Origin");
    headers.set("access-control-allow-credentials", "true");
  }
  headers.set("access-control-allow-methods", "GET, POST, PATCH, DELETE, OPTIONS");
  headers.set("access-control-allow-headers", "Content-Type, Authorization");
  headers.set("access-control-max-age", "86400");
  return headers;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    let response: Response;
    if (url.pathname === "/health" && request.method === "GET") {
      response = json({ ok: true, service: "offorodo-space-api", version: API_VERSION });
    } else if (url.pathname === "/api/v1/status" && request.method === "GET") {
      try {
        await env.DB.prepare("SELECT 1 AS ok").first();
        response = json({ ok: true, api: API_VERSION, database: "connected" });
      } catch {
        response = json({ ok: false, api: API_VERSION, database: "unavailable" }, 503);
      }
    } else if (url.pathname.startsWith("/api/")) {
      response = json({ error: { code: "not_implemented", message: "This API route is not available yet." } }, 501);
    } else {
      response = json({ error: { code: "not_found", message: "Route not found." } }, 404);
    }

    const headers = new Headers(response.headers);
    cors.forEach((value, key) => headers.set(key, value));
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};
