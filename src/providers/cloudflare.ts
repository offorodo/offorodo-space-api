import type { Adapter, Call, Context, Resource, Status } from "./types";
import { iso, repoUrl } from "./util";

const API = "https://api.cloudflare.com/client/v4";
type Account = { id: string; name: string | null };

/** Page-numbered listing. Stops on a short page or the reported last page. */
async function paged(call: Call, url: string, size: number, context: Context, group: string): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= 20; page++) {
    const body = await call(`${url}${url.includes("?") ? "&" : "?"}per_page=${size}&page=${page}`);
    out.push(...body.result);
    const total = body.result_info?.total_pages;
    if (total ? page >= total : body.result.length < size) return out;
  }
  context.failed(group, `Showing the first ${out.length} ${group} resources.`);
  return out;
}

type Lister = (account: Account, call: Call, context: Context) => Promise<Resource[]>;
const base = (a: Account) => `${API}/accounts/${encodeURIComponent(a.id)}`;
const dash = (a: Account, path = "") => `https://dash.cloudflare.com/${encodeURIComponent(a.id)}${path}`;
function resource(a: Account, group: string, id: string, name: string, more: Partial<Resource>): Resource {
  return {
    id: `${group}:${a.id}:${id}`, group, name, project: null, kind: group, workspace: a.name, status: "unknown",
    detail: "Status not reported", url: null, dashboardUrl: dash(a), updatedAt: null, ...more,
  };
}

const LISTERS: [group: string, label: string, list: Lister][] = [
  ["worker", "Workers", async (a, call, context) => {
    const scripts = (await call(`${base(a)}/workers/scripts`)).result;
    const domains: any[] = await call(`${base(a)}/workers/domains`).then((b) => b.result,
      (e: Error) => { context.warn(`Worker custom domains unavailable. ${e.message}`); return []; });
    return scripts.map((w: any) => {
      const own = domains.filter((d) => d.service === w.id).map((d) => d.hostname);
      return resource(a, "worker", w.id, w.id, {
        kind: "Worker", domains: own, url: own[0] ? `https://${own[0]}` : null,
        dashboardUrl: dash(a, `/workers/services/view/${encodeURIComponent(w.id)}`),
        createdAt: iso(w.created_on), updatedAt: iso(w.modified_on), deployedAt: iso(w.modified_on),
      });
    });
  }],
  ["pages", "Pages", async (a, call, context) => (await paged(call, `${base(a)}/pages/projects`, 10, context, "pages")).map((p) => { // 10 is the maximum
    const deploy = p.latest_deployment, stage = deploy?.latest_stage, source = p.source?.config;
    const status: Status = stage?.status === "failure" ? "failed" : stage?.status === "active" ? "deploying"
      : stage?.status === "success" && stage.name === "deploy" ? "live" : "unknown";
    const host = p.domains?.[0] ?? p.subdomain;
    return resource(a, "pages", p.name, p.name, {
      kind: "Pages", project: p.name, status, detail: stage ? `${stage.name} ${stage.status}` : "No deployment",
      url: host ? `https://${host}` : null, domains: (p.domains ?? []).filter((d: string) => !d.endsWith(".pages.dev")),
      repo: source?.owner && source?.repo_name ? repoUrl(`${source.owner}/${source.repo_name}`) : null, branch: p.production_branch ?? null,
      dashboardUrl: dash(a, `/pages/view/${encodeURIComponent(p.name)}`),
      createdAt: iso(p.created_on), updatedAt: iso(deploy?.modified_on ?? p.created_on), deployedAt: iso(deploy?.created_on),
      deployments: deploy?.id ? [{ id: deploy.id, status: `${stage?.name ?? ""} ${stage?.status ?? ""}`.trim(), at: iso(deploy.created_on) }] : [],
    });
  })],
  ["d1", "D1 databases", async (a, call, context) => (await paged(call, `${base(a)}/d1/database`, 100, context, "d1")).map((d) =>
    resource(a, "d1", d.uuid, d.name, { kind: "D1 database", createdAt: iso(d.created_at), sizeBytes: d.file_size ?? null, dashboardUrl: dash(a, `/workers/d1/databases/${encodeURIComponent(d.uuid)}`) }))],
  ["kv", "KV namespaces", async (a, call, context) => (await paged(call, `${base(a)}/storage/kv/namespaces`, 100, context, "kv")).map((k) =>
    resource(a, "kv", k.id, k.title, { kind: "KV namespace", dashboardUrl: dash(a, `/workers/kv/namespaces/${encodeURIComponent(k.id)}`) }))],
  ["r2", "R2 buckets", async (a, call, context) => {
    const out: Resource[] = [];
    let cursor = "";
    for (let page = 0; page < 10; page++) {
      const body = await call(`${base(a)}/r2/buckets?per_page=1000${cursor}`);
      out.push(...body.result.buckets.map((b: any) => resource(a, "r2", b.name, b.name, { kind: "R2 bucket", createdAt: iso(b.creation_date), dashboardUrl: dash(a, `/r2/default/buckets/${encodeURIComponent(b.name)}`) })));
      if (!body.result_info?.cursor) return out;
      cursor = `&cursor=${encodeURIComponent(body.result_info.cursor)}`;
    }
    context.failed("r2", "Showing the first 10000 R2 buckets.");
    return out;
  }],
  ["zone", "Zones", async (a, call, context) => (await paged(call, `${API}/zones?account.id=${encodeURIComponent(a.id)}`, 50, context, "zone")).map((z) =>
    resource(a, "zone", z.id, z.name, {
      kind: "DNS zone", status: z.status === "active" ? "live" : z.paused ? "suspended" : "unknown", detail: String(z.status ?? "Status not reported"),
      url: `https://${z.name}`, domains: [z.name], plan: z.plan?.name ?? null, createdAt: iso(z.created_on), updatedAt: iso(z.modified_on),
      dashboardUrl: dash(a, `/${encodeURIComponent(z.name)}`),
    }))],
];

export const cloudflare: Adapter = {
  id: "cloudflare", name: "Cloudflare", tokenField: "token",
  help: "Use an API token with read access to Workers Scripts, Pages, D1, KV, R2 and Zones. Deploying and rolling back also need edit access to Workers Scripts and Pages. Missing permissions are listed after syncing.",
  fields: [{ name: "token", label: "API token", secret: true, required: true }, { name: "accountId", label: "Account ID", secret: false, required: false }],
  async list({ accountId }, call, context) {
    const accounts: Account[] = accountId
      ? [{ id: accountId, name: await call(`${API}/accounts/${encodeURIComponent(accountId)}`).then((b) => b.result?.name ?? null, () => null) }]
      : (await paged(call, `${API}/accounts`, 50, context, "account")).map((a) => ({ id: a.id, name: a.name }));
    if (!accounts.length) throw new Error("This token can't list any accounts. Add the Account ID.");
    const out: Resource[] = [];
    let succeeded = 0, firstError: Error | undefined;
    for (const account of accounts) {
      await Promise.all(LISTERS.map(async ([group, label, list]) => {
        try { out.push(...await list(account, call, context)); succeeded++; }
        catch (e) { firstError ??= e as Error; context.failed(group, `${label} unavailable. ${(e as Error).message}`); }
      }));
    }
    if (!succeeded) throw firstError!;
    return out;
  },
};
