import type { Adapter, Resource, Status } from "./types";

const STATUS: Record<string, Status> = { READY: "live", BUILDING: "deploying", QUEUED: "deploying", INITIALIZING: "deploying", ERROR: "failed" };
const iso = (ms?: number) => ms ? new Date(ms).toISOString() : null;

export const vercel: Adapter = {
  id: "vercel", name: "Vercel", tokenField: "token",
  help: "Create a token in Vercel account settings. Add each team as its own account.",
  fields: [{ name: "token", label: "Access token", secret: true, required: true }, { name: "teamId", label: "Team ID", secret: false, required: false }],
  async list({ teamId }, call, warn) {
    const team = teamId ? `&teamId=${encodeURIComponent(teamId)}` : "";
    // Only used to build dashboard links.
    const scope: string | null = await (teamId
      ? call(`https://api.vercel.com/v2/teams/${encodeURIComponent(teamId)}`).then((r) => r.slug)
      : call("https://api.vercel.com/v2/user").then((r) => r.user?.username)).catch(() => null);
    const out: Resource[] = [];
    let from = "";
    for (let page = 0; page < 5; page++) {
      const body = await call(`https://api.vercel.com/v10/projects?limit=100${from}${team}`);
      for (const p of body.projects) {
        const d = p.targets?.production ?? p.latestDeployments?.[0];
        const state = String(d?.readyState ?? "");
        const host = p.targets?.production?.alias?.[0] ?? d?.url;
        out.push({
          id: p.id, project: p.name, name: p.name, kind: p.framework ?? "project",
          status: p.paused ? "suspended" : STATUS[state] ?? "unknown",
          detail: p.paused ? "Paused" : state ? state.toLowerCase() : "No deployment reported",
          url: host ? `https://${host}` : null,
          dashboardUrl: scope ? `https://vercel.com/${encodeURIComponent(scope)}/${encodeURIComponent(p.name)}` : null,
          updatedAt: iso(d?.createdAt ?? p.updatedAt),
        });
      }
      if (!body.pagination?.next) return out;
      from = `&from=${body.pagination.next}`;
    }
    warn("Showing the first 500 projects.");
    return out;
  },
};
