import { currentSession, requireMutation, json, type Env } from "./index";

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

export async function backupRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/v1/backups" && url.pathname !== "/api/v1/backups/run") return null;
  const session = await currentSession(request, env);
  if (!session) return fail(401);
  if (session.guest || session.role !== "owner") return fail(403);
  if (request.method === "GET" && url.pathname === "/api/v1/backups") {
    try {
      const response = await github(env, "/repos/" + REPO + "/actions/workflows/backup.yml/runs?per_page=30");
      if (!response.ok) return fail(response.status === 401 || response.status === 403 ? 503 : 502);
      const data = await response.json() as { workflow_runs?: Array<Record<string, unknown>> };
      return reply((data.workflow_runs ?? []).map((run) => ({
        id: run.id, status: run.status, conclusion: run.conclusion,
        created_at: run.created_at, updated_at: run.updated_at,
        html_url: run.html_url, event: run.event,
      })));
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
  return fail(405);
}
