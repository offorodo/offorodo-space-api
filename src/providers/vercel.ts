import type { Adapter, Resource, Status } from "./types";
import { due, iso, repoUrl } from "./util";

const API = "https://api.vercel.com";
const STATUS: Record<string, Status> = { READY: "live", BUILDING: "deploying", QUEUED: "deploying", INITIALIZING: "deploying", ERROR: "failed" };

function repository(link: any): string | null {
  if (!link) return null;
  if (String(link.type).startsWith("github")) return repoUrl(`${link.org}/${link.repo}`);
  if (link.type === "gitlab") return `https://gitlab.com/${link.projectNamespace}/${link.projectName}`;
  if (link.type === "bitbucket") return `https://bitbucket.org/${link.owner}/${link.slug}`;
  return null;
}

export const vercel: Adapter = {
  id: "vercel", name: "Vercel", tokenField: "token",
  help: "Create a token in Vercel account settings. Leave the team ID blank to read every team the token can access.",
  fields: [{ name: "token", label: "Access token", secret: true, required: true }, { name: "teamId", label: "Team ID", secret: false, required: false }],
  async list({ teamId }, call, context) {
    type Team = { id: string | null; slug: string | null; name: string | null };
    let teams: Team[];
    if (teamId) {
      teams = [await call(`${API}/v2/teams/${encodeURIComponent(teamId)}`).then(
        (t): Team => ({ id: teamId, slug: t.slug, name: t.name ?? t.slug }), (): Team => ({ id: teamId, slug: null, name: null }))];
    } else {
      teams = await call(`${API}/v2/teams?limit=100`).then((b) => b.teams.map((t: any) => ({ id: t.id, slug: t.slug, name: t.name ?? t.slug })),
        (e: Error) => { context.warn(`Teams unavailable, showing the personal scope only. ${e.message}`); return []; });
      if (!teams.length) {
        const name: string | null = await call(`${API}/v2/user`).then((r) => r.user?.username ?? null, () => null);
        teams = [{ id: null, slug: name, name }];
      }
    }
    const out: Resource[] = [];
    const teamOf = new Map<string, string>();
    for (const team of teams) {
      const scope = team.id ? `&teamId=${encodeURIComponent(team.id)}` : "";
      let from = "";
      for (let page = 0; ; page++) {
        const body = await call(`${API}/v10/projects?limit=100${from}${scope}`);
        for (const p of body.projects) {
          const d = p.targets?.production ?? p.latestDeployments?.[0];
          const state = String(d?.readyState ?? "");
          const host = p.targets?.production?.alias?.[0] ?? d?.url;
          if (team.id) teamOf.set(p.id, team.id);
          out.push({
            id: p.id, group: "project", scope: team.id, project: p.name, name: p.name, kind: p.framework ?? "project", workspace: team.name,
            status: p.paused ? "suspended" : STATUS[state] ?? "unknown",
            detail: p.paused ? "Paused" : state ? state.toLowerCase() : "No deployment reported",
            url: host ? `https://${host}` : null,
            dashboardUrl: team.slug ? `https://vercel.com/${encodeURIComponent(team.slug)}/${encodeURIComponent(p.name)}` : null,
            repo: repository(p.link), branch: p.link?.productionBranch ?? null, environment: d?.target ?? null,
            createdAt: iso(p.createdAt), updatedAt: iso(p.updatedAt), deployedAt: iso(d?.createdAt),
            deployments: (p.latestDeployments ?? []).slice(0, 5).map((x: any) => ({ id: x.id, status: String(x.readyState ?? "").toLowerCase(), at: iso(x.createdAt) })),
          });
        }
        if (!body.pagination?.next) break;
        if (page === 9) { context.failed("project", "Showing the first 1000 projects in a team."); break; }
        from = `&from=${body.pagination.next}`;
      }
    }
    // Domains need one request per project.
    for (const r of out) {
      const old = context.previous.get(r.id);
      if (old) Object.assign(r, { domains: old.domains, checkedAt: old.checkedAt });
    }
    const queue = due(out, context);
    let done = 0;
    while (done < queue.length && context.remaining() > 0) {
      await Promise.all(queue.slice(done, done += Math.min(5, context.remaining())).map(async (r) => {
        const team = teamOf.get(r.id);
        try {
          const body = await call(`${API}/v9/projects/${encodeURIComponent(r.id)}/domains?limit=50${team ? `&teamId=${encodeURIComponent(team)}` : ""}`);
          r.domains = body.domains.map((d: any) => d.name).filter((n: string) => !n.endsWith(".vercel.app"));
          r.checkedAt = new Date().toISOString();
        } catch { context.warn(`Domains unavailable for ${r.name}.`); }
      }));
    }
    if (done < queue.length) context.warn(`${queue.length - done} projects still need their domains. They are read in later syncs.`);
    return out;
  },
};
