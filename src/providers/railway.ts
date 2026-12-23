import type { Adapter, Call, Resource, Status } from "./types";
import { iso, nodes, repoUrl } from "./util";

const API = "https://backboard.railway.com/graphql/v2";
const STATUS: Record<string, Status> = {
  SUCCESS: "live", BUILDING: "deploying", DEPLOYING: "deploying", INITIALIZING: "deploying", QUEUED: "deploying", WAITING: "deploying",
  FAILED: "failed", CRASHED: "failed", SLEEPING: "suspended",
};
export const WORKSPACES = "query { apiToken { workspaces { id name } } }";
const STORAGE = `volumes { edges { node { id name createdAt volumeInstances { edges { node { environmentId currentSizeMB region } } } } } }
  buckets { edges { node { id name createdAt } } }`;
export const projectsQuery = (storage: boolean) => `query($after: String, $workspaceId: String) { projects(first: 10, after: $after, workspaceId: $workspaceId) { pageInfo { hasNextPage endCursor } edges { node {
  id name createdAt
  environments { edges { node { id name } } }
  services { edges { node { id name createdAt serviceInstances { edges { node {
    environmentId region source { repo image } latestDeployment { id status createdAt meta } domains { serviceDomains { domain } customDomains { domain } }
  } } } } } }
  ${storage ? STORAGE : ""}
} } } }`;

async function query(call: Call, q: string, variables: object = {}) {
  const body: any = await call(API, { method: "POST", body: JSON.stringify({ query: q, variables }) });
  if (body.errors?.length || !body.data) {
    const message: string = body.errors?.[0]?.message ?? "Railway returned no data.";
    throw new Error(/not authorized|unauthorized/i.test(message) ? "Railway denied access. Check the token and its workspace." : message);
  }
  return body.data;
}

function resources(project: any, workspace: string | null): Resource[] {
  const environments = new Map<string, string>(nodes(project.environments).map((e) => [e.id, e.name]));
  const page = `https://railway.com/project/${encodeURIComponent(project.id)}`;
  const common = { project: project.name as string, projectId: project.id as string, workspace };
  const out: Resource[] = [];
  for (const service of nodes(project.services)) {
    const instances = nodes(service.serviceInstances);
    for (const instance of instances.length ? instances : [null]) {
      const deploy = instance?.latestDeployment, state: string = deploy?.status ?? "", env: string | undefined = instance?.environmentId;
      const custom: string[] = instance?.domains?.customDomains?.map((d: any) => d.domain) ?? [];
      const host = custom[0] ?? instance?.domains?.serviceDomains?.[0]?.domain;
      out.push({
        ...common, id: env ? `${service.id}:${env}` : service.id, environmentId: env ?? null, group: "service", name: service.name, kind: "service",
        environment: env ? environments.get(env) ?? env : null, region: instance?.region ?? null,
        status: STATUS[state] ?? "unknown", detail: state ? state.toLowerCase() : "No deployment",
        url: host ? `https://${host}` : null, domains: custom,
        repo: repoUrl(instance?.source?.repo ?? deploy?.meta?.repo), branch: deploy?.meta?.branch ?? null, source: instance?.source?.image ?? null,
        dashboardUrl: `${page}/service/${encodeURIComponent(service.id)}${env ? `?environmentId=${encodeURIComponent(env)}` : ""}`,
        createdAt: iso(service.createdAt), deployedAt: iso(deploy?.createdAt), updatedAt: iso(deploy?.createdAt),
        deployments: deploy ? [{ id: deploy.id, status: state.toLowerCase(), at: iso(deploy.createdAt) }] : [],
      });
    }
  }
  const storage = (x: any, kind: string, more: Partial<Resource>): Resource => ({
    ...common, id: x.id, group: "storage", name: x.name, kind, status: "unknown", detail: "Status not reported",
    url: null, dashboardUrl: page, createdAt: iso(x.createdAt), updatedAt: iso(x.createdAt), ...more,
  });
  for (const v of nodes(project.volumes)) {
    const instances = nodes(v.volumeInstances);
    out.push(storage(v, "volume", {
      region: instances[0]?.region ?? null, environment: environments.get(instances[0]?.environmentId) ?? null,
      sizeBytes: instances.length ? instances.reduce((t, i) => t + (i.currentSizeMB ?? 0), 0) * 1_000_000 : null,
    }));
  }
  for (const b of nodes(project.buckets)) out.push(storage(b, "bucket", {}));
  return out;
}

export const railway: Adapter = {
  id: "railway", name: "Railway", tokenField: "token",
  help: "Use an account or workspace token. Project tokens are not supported.",
  fields: [{ name: "token", label: "API token", secret: true, required: true }],
  async list(_values, call, context) {
    const workspaces: { id: string | null; name: string | null }[] = await query(call, WORKSPACES)
      .then((d) => d.apiToken?.workspaces ?? [], () => []);
    const out: Resource[] = [];
    let storage = true;
    for (const w of workspaces.length ? workspaces : [{ id: null, name: null }]) {
      let after: string | null = null;
      for (let page = 0; ; page++) {
        const variables: object = { after, workspaceId: w.id };
        let data: any;
        try { data = await query(call, projectsQuery(storage), variables); }
        catch (e) {
          if (!storage) throw e;
          // Volumes and buckets can be refused on their own, so try once without them.
          storage = false;
          data = await query(call, projectsQuery(false), variables);
          context.failed("storage", `Volumes and buckets unavailable. ${(e as Error).message}`);
        }
        for (const project of nodes(data.projects)) out.push(...resources(project, w.name));
        if (!data.projects.pageInfo?.hasNextPage) break;
        if (page === 19) { context.failed("service", "Showing the first 200 projects in a workspace."); break; }
        after = data.projects.pageInfo.endCursor;
      }
    }
    return out;
  },
};
