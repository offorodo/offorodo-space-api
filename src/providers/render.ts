import type { Adapter, Resource, Status } from "./types";

const API = "https://api.render.com/v1";
const DEPLOY_CHECKS = 25;
const STATUS: Record<string, Status> = {
  live: "live", created: "deploying", queued: "deploying", build_in_progress: "deploying", update_in_progress: "deploying", pre_deploy_in_progress: "deploying",
  build_failed: "failed", update_failed: "failed", pre_deploy_failed: "failed",
};

export const render: Adapter = {
  id: "render", name: "Render", tokenField: "token",
  help: "Create an API key in Render account settings. It covers every workspace you can access.",
  fields: [{ name: "token", label: "API key", secret: true, required: true }],
  async list(_values, call, warn) {
    const pages = async (path: string, key: string) => {
      const items: any[] = [];
      let cursor = "";
      for (let page = 0; page < 5; page++) {
        const rows: any[] = await call(`${API}/${path}?limit=100${cursor}`);
        items.push(...rows.map((r) => r[key]));
        if (rows.length < 100) return items;
        cursor = `&cursor=${encodeURIComponent(rows[rows.length - 1].cursor)}`;
      }
      warn(`Showing the first 500 ${path}.`);
      return items;
    };
    const services = await pages("services", "service");
    const projects = await pages("projects", "project").catch(() => { warn("Project names are unavailable."); return [] as any[]; });
    const projectByEnv = new Map<string, string>(projects.flatMap((p) => (p.environmentIds ?? []).map((e: string) => [e, p.name] as [string, string])));
    const out: Resource[] = services.map((s) => ({
      id: s.id, project: projectByEnv.get(s.environmentId) ?? null, name: s.name, kind: String(s.type).replace(/_/g, " "),
      status: s.suspended === "suspended" ? "suspended" : "unknown",
      detail: s.suspended === "suspended" ? "Suspended" : "Deploy status not checked",
      url: s.serviceDetails?.url ?? null, dashboardUrl: s.dashboardUrl ?? null, updatedAt: s.updatedAt ?? null,
    }));
    const active = out.filter((r) => r.status !== "suspended");
    if (active.length > DEPLOY_CHECKS) warn(`Deploy status is checked for ${DEPLOY_CHECKS} of ${active.length} active services.`);
    for (let i = 0; i < Math.min(active.length, DEPLOY_CHECKS); i += 5) {
      await Promise.all(active.slice(i, Math.min(i + 5, DEPLOY_CHECKS)).map(async (r) => {
        try {
          const state: string | undefined = (await call(`${API}/services/${encodeURIComponent(r.id)}/deploys?limit=1`))[0]?.deploy?.status;
          r.status = STATUS[state ?? ""] ?? "unknown";
          r.detail = state ? state.replace(/_/g, " ") : "No deploys";
        } catch { r.detail = "Deploy status unavailable"; }
      }));
    }
    return out;
  },
};
