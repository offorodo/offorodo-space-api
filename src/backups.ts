import { bodyJson, currentSession, requireMutation, json, type Env } from "./index";

const reply = (data: unknown, status = 200) => json({ data }, status);
const fail = (status: number) => json({ error: { code: "backup_error", message: "Backup request failed." } }, status);
const REPO = "offorodo/offorodo-space-api";
const API = "https://api.github.com";

async function github(env: Env, path: string, init: RequestInit = {}) {
  if (!env.GITHUB_ACTIONS_TOKEN) throw new Error("not_configured");
  return fetch(API + path, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: "Bearer " + env.GITHUB_ACTIONS_TOKEN,
      "x-github-api-version": "2022-11-28",
      "content-type": "application/json",
      ...init.headers,
    },
  });
}

async function koofrArchives(env: Env) {
  if (!env.KOOFR_USER || !env.KOOFR_APP_PASSWORD) return [];
  const auth = "Basic " + btoa(env.KOOFR_USER + ":" + env.KOOFR_APP_PASSWORD);
  const result: Array<{ tier: string; name: string; size: number; modified_at: string | null; destination: string }> = [];
  for (const tier of ["daily", "weekly", "monthly"]) {
    try {
      const response = await fetch("https://app.koofr.net/dav/Koofr/Offorodo/backups/" + tier, {
        method: "PROPFIND",
        headers: { authorization: auth, depth: "1", "content-type": "application/xml" },
        body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/><d:getlastmodified/><d:resourcetype/></d:prop></d:propfind>',
      });
      if (!response.ok) continue;
      const xml = await response.text();
      for (const block of xml.match(/<(?:[a-z0-9]+:)?response\b[\s\S]*?<\/(?:[a-z0-9]+:)?response>/gi) ?? []) {
        const href = block.match(/<(?:[a-z0-9]+:)?href[^>]*>([^<]+)</i)?.[1];
        if (!href) continue;
        const name = decodeURIComponent(href.split("/").filter(Boolean).pop() ?? "");
        if (!/^offorodo-[\w-]+\.tar\.gz$/.test(name)) continue;
        const size = Number(block.match(/<(?:[a-z0-9]+:)?getcontentlength[^>]*>([0-9]+)</i)?.[1] ?? 0);
        const modified = block.match(/<(?:[a-z0-9]+:)?getlastmodified[^>]*>([^<]+)</i)?.[1] ?? null;
        result.push({ tier, name, size, modified_at: modified, destination: "Offorodo/backups/" + tier + "/" + name });
      }
    } catch { /* A missing tier is an empty history. */ }
  }
  return result.sort((a, b) => (b.modified_at ?? "").localeCompare(a.modified_at ?? ""));
}

export async function backupRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (!["/api/v1/backups", "/api/v1/backups/run", "/api/v1/backups/restore"].includes(url.pathname)) return null;
  const session = await currentSession(request, env);
  if (!session) return fail(401);
  if (session.guest || session.role !== "owner") return fail(403);

  if (request.method === "GET" && url.pathname === "/api/v1/backups") {
    try {
      const [backupResponse, restoreResponse] = await Promise.all([
        github(env, "/repos/" + REPO + "/actions/workflows/backup.yml/runs?per_page=30"),
        github(env, "/repos/" + REPO + "/actions/workflows/restore.yml/runs?per_page=10"),
      ]);
      if (!backupResponse.ok || !restoreResponse.ok) {
        const status = [backupResponse, restoreResponse].some((r) => r.status === 401 || r.status === 403) ? 503 : 502;
        return fail(status);
      }
      const backupData = await backupResponse.json() as { workflow_runs?: Array<Record<string, unknown>> };
      const restoreData = await restoreResponse.json() as { workflow_runs?: Array<Record<string, unknown>> };
      const archives = await koofrArchives(env);
      const mapRun = (run: Record<string, unknown>) => ({
        id: run.id, status: run.status, conclusion: run.conclusion,
        created_at: run.created_at, updated_at: run.updated_at,
        html_url: run.html_url, event: run.event,
      });
      return reply({
        runs: (backupData.workflow_runs ?? []).map(mapRun),
        restores: (restoreData.workflow_runs ?? []).map(mapRun),
        archives,
      });
    } catch { return fail(503); }
  }

  if (request.method === "POST" && url.pathname === "/api/v1/backups/run") {
    const checked = await requireMutation(request, env);
    if (checked.response) return checked.response;
    if (checked.session.guest || checked.session.role !== "owner") return fail(403);
    try {
      const response = await github(env, "/repos/" + REPO + "/actions/workflows/backup.yml/dispatches", {
        method: "POST", body: JSON.stringify({ ref: "main" }),
      });
      if (response.status !== 204) return fail(response.status === 401 || response.status === 403 ? 503 : 502);
      return reply({ queued: true }, 202);
    } catch { return fail(503); }
  }

  if (request.method === "POST" && url.pathname === "/api/v1/backups/restore") {
    const checked = await requireMutation(request, env);
    if (checked.response) return checked.response;
    if (checked.session.guest || checked.session.role !== "owner") return fail(403);
    const body = await bodyJson(request);
    const tier = body?.tier;
    const archive = body?.archive;
    if (!["daily", "weekly", "monthly"].includes(String(tier))
      || typeof archive !== "string" || !/^offorodo-[\w-]+\.tar\.gz$/.test(archive)
      || body?.confirmation !== "RESTORE TO NEW DATABASE") return fail(400);
    try {
      const response = await github(env, "/repos/" + REPO + "/actions/workflows/restore.yml/dispatches", {
        method: "POST",
        body: JSON.stringify({ ref: "main", inputs: { tier, archive, confirmation: "RESTORE TO NEW DATABASE" } }),
      });
      if (response.status !== 204) return fail(response.status === 401 || response.status === 403 ? 503 : 502);
      return reply({ queued: true, tier, archive, production_overwritten: false }, 202);
    } catch { return fail(503); }
  }

  return fail(405);
}
