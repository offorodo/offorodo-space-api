import type { Adapter, Resource, Status } from "./types";

const STATUS: Record<string, Status> = {
  SUCCESS: "live", BUILDING: "deploying", DEPLOYING: "deploying", INITIALIZING: "deploying", QUEUED: "deploying", WAITING: "deploying",
  FAILED: "failed", CRASHED: "failed", SLEEPING: "suspended",
};
const QUERY = `query($after: String) { projects(first: 10, after: $after) { pageInfo { hasNextPage endCursor } edges { node {
  id name
  environments { edges { node { id name } } }
  services { edges { node { id name serviceInstances { edges { node {
    environmentId latestDeployment { status createdAt } domains { serviceDomains { domain } customDomains { domain } }
  } } } } } }
} } } }`;
const nodes = (c: any): any[] => c?.edges?.map((e: any) => e.node) ?? [];

export const railway: Adapter = {
  id: "railway", name: "Railway", tokenField: "token",
  help: "Use an account or workspace token. Project tokens are not supported.",
  fields: [{ name: "token", label: "API token", secret: true, required: true }],
  async list(_values, call, warn) {
    const out: Resource[] = [];
    let after: string | null = null;
    for (let page = 0; page < 10; page++) {
      const body: any = await call("https://backboard.railway.com/graphql/v2", { method: "POST", body: JSON.stringify({ query: QUERY, variables: { after } }) });
      if (body.errors?.length || !body.data?.projects) throw new Error(body.errors?.[0]?.message ?? "Railway returned no data.");
      for (const project of nodes(body.data.projects)) {
        const environments = new Map(nodes(project.environments).map((e) => [e.id, e.name]));
        for (const service of nodes(project.services)) {
          const instances = nodes(service.serviceInstances);
          for (const instance of instances.length ? instances : [null]) {
            const state: string = instance?.latestDeployment?.status ?? "";
            const host = instance?.domains?.customDomains?.[0]?.domain ?? instance?.domains?.serviceDomains?.[0]?.domain;
            const env = instance?.environmentId;
            out.push({
              id: env ? `${service.id}:${env}` : service.id, project: project.name, name: service.name,
              kind: environments.get(env) ?? "service",
              status: STATUS[state] ?? "unknown", detail: state ? state.toLowerCase() : "No deployment",
              url: host ? `https://${host}` : null,
              dashboardUrl: `https://railway.com/project/${encodeURIComponent(project.id)}/service/${encodeURIComponent(service.id)}${env ? `?environmentId=${encodeURIComponent(env)}` : ""}`,
              updatedAt: instance?.latestDeployment?.createdAt ?? null,
            });
          }
        }
      }
      if (!body.data.projects.pageInfo?.hasNextPage) return out;
      after = body.data.projects.pageInfo.endCursor;
    }
    warn("Showing the first 100 projects.");
    return out;
  },
};
