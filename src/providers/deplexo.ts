/** https://docs.deplexo.com/reference/user-api/. The reference lists the routes but not every response field, so fields are read defensively. */
import type { Adapter, Resource, Status } from "./types";
import { due, iso, repoUrl } from "./util";

export const DEPLEXO_API = "https://deplexo.com/user/api/v1";
const STATUS: Record<string, Status> = {
  running: "live", live: "live", active: "live", healthy: "live", success: "live", succeeded: "live", deployed: "live",
  queued: "deploying", pending: "deploying", building: "deploying", deploying: "deploying", starting: "deploying", restarting: "deploying",
  failed: "failed", error: "failed", crashed: "failed", build_failed: "failed", unhealthy: "failed",
  stopped: "suspended", stopping: "suspended", suspended: "suspended", paused: "suspended",
};
export const deplexoStatus = (value: unknown): Status => STATUS[String(value ?? "").toLowerCase()] ?? "unknown";
/** An answer may or may not be wrapped. */
export const unwrap = (body: any): any => body?.data ?? body?.app ?? body ?? {};

/** Accepts a full https address or a bare host name. */
function address(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v !== "string" || !v) continue;
    if (v.startsWith("https://")) return v;
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(v)) return `https://${v}`;
  }
  return null;
}

export const deplexo: Adapter = {
  id: "deplexo", name: "Deplexo", tokenField: "token",
  help: "Create a key at deplexo.com/api-keys with app:read. Add app:start, app:stop and app:restart to control apps from here.",
  fields: [{ name: "token", label: "API key", secret: true, required: true }],
  async list(_values, call, context) {
    const me = unwrap(await call(`${DEPLEXO_API}/me`));
    if (!Array.isArray(me.apps)) throw new Error("Deplexo didn't return a list of apps.");
    const apps: Resource[] = me.apps.map((a: any): Resource => {
      const id = String(a.id ?? a.uuid ?? a.appId);
      const old = context.previous.get(id);
      return {
        id, group: "app", project: a.name ?? id, name: a.name ?? id, kind: "app",
        status: deplexoStatus(a.status), detail: a.status ? String(a.status) : "Status not reported",
        url: old?.url ?? null, repo: old?.repo ?? null, branch: old?.branch ?? null, domains: old?.domains, checkedAt: old?.checkedAt,
        createdAt: old?.createdAt ?? null, updatedAt: iso(a.updatedAt ?? a.updated_at),
        dashboardUrl: "https://deplexo.com/apps", metricsSupported: false,
      };
    });
    // The address and repository need one request per app.
    const queue = due(apps, context);
    let done = 0;
    while (done < queue.length && context.remaining() > 0) {
      await Promise.all(queue.slice(done, done += Math.min(4, context.remaining())).map(async (r) => {
        try {
          const a = unwrap(await call(`${DEPLEXO_API}/apps/${encodeURIComponent(r.id)}`));
          const domains: string[] = (a.domains ?? a.customDomains ?? []).map((d: any) => typeof d === "string" ? d : d?.domain ?? d?.name).filter(Boolean);
          r.domains = domains;
          r.url = address(a.url, a.publicUrl, a.public_url, a.appUrl, domains[0], a.domain, a.hostname);
          r.repo = repoUrl(a.repoUrl ?? a.repo_url);
          r.branch = a.branch ?? null;
          r.createdAt = iso(a.createdAt ?? a.created_at);
          r.checkedAt = new Date().toISOString();
        } catch { context.warn(`Details unavailable for ${r.name}.`); }
      }));
    }
    return apps;
  },
};
