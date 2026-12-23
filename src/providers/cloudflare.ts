import type { Adapter, Call, Resource, Status } from "./types";

async function workers(base: string, account: string, call: Call): Promise<Resource[]> {
  const body = await call(`${base}/workers/scripts`);
  return body.result.map((w: any) => ({
    id: `worker:${w.id}`, project: null, name: w.id, kind: "Worker", status: "unknown", detail: "Status not reported", url: null,
    dashboardUrl: `https://dash.cloudflare.com/${account}/workers/services/view/${encodeURIComponent(w.id)}`, updatedAt: w.modified_on ?? null,
  }));
}

async function pages(base: string, account: string, call: Call, warn: (m: string) => void): Promise<Resource[]> {
  const out: Resource[] = [];
  for (let page = 1; page <= 20; page++) {
    const body = await call(`${base}/pages/projects?per_page=10&page=${page}`); // 10 is the maximum
    for (const p of body.result) {
      const stage = p.latest_deployment?.latest_stage;
      const status: Status = stage?.status === "failure" ? "failed" : stage?.status === "active" ? "deploying"
        : stage?.status === "success" && stage.name === "deploy" ? "live" : "unknown";
      const host = p.domains?.[0] ?? p.subdomain;
      out.push({
        id: `pages:${p.name}`, project: p.name, name: p.name, kind: "Pages", status,
        detail: stage ? `${stage.name} ${stage.status}` : "No deployment",
        url: host ? `https://${host}` : null,
        dashboardUrl: `https://dash.cloudflare.com/${account}/pages/view/${encodeURIComponent(p.name)}`,
        updatedAt: p.latest_deployment?.modified_on ?? p.created_on ?? null,
      });
    }
    if (page >= (body.result_info?.total_pages ?? 1)) return out;
  }
  warn("Showing the first 200 Pages projects.");
  return out;
}

export const cloudflare: Adapter = {
  id: "cloudflare", name: "Cloudflare", tokenField: "token",
  help: "Use an API token with read access to Workers Scripts and Pages.",
  fields: [{ name: "token", label: "API token", secret: true, required: true }, { name: "accountId", label: "Account ID", secret: false, required: true }],
  async list({ accountId }, call, warn) {
    const account = encodeURIComponent(accountId), base = `https://api.cloudflare.com/client/v4/accounts/${account}`;
    const [w, p] = await Promise.allSettled([workers(base, account, call), pages(base, account, call, warn)]);
    if (w.status === "rejected" && p.status === "rejected") throw w.reason;
    if (w.status === "rejected") warn(`Workers unavailable. ${w.reason.message}`);
    if (p.status === "rejected") warn(`Pages unavailable. ${p.reason.message}`);
    return [w, p].flatMap((r) => r.status === "fulfilled" ? r.value : []);
  },
};
