import type { Adapter, Call, Context, Resource, Status } from "./types";
import { due, iso, repoUrl } from "./util";

const API = "https://api.render.com/v1";
/** Requests kept back from deploy checks so CPU and memory still get read. */
const METRIC_RESERVE = 12;
const STATUS: Record<string, Status> = {
  live: "live", created: "deploying", queued: "deploying", build_in_progress: "deploying", update_in_progress: "deploying", pre_deploy_in_progress: "deploying",
  build_failed: "failed", update_failed: "failed", pre_deploy_failed: "failed",
};
const DATASTORE: Record<string, Status> = {
  available: "live", creating: "deploying", config_restart: "deploying", updating_instance: "deploying", recovery_in_progress: "deploying",
  unavailable: "failed", recovery_failed: "failed", suspended: "suspended",
};
const words = (s: unknown) => String(s ?? "").replace(/_/g, " ");
const SCALE: Record<string, number> = { kb: 1e3, mb: 1e6, gb: 1e9, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3 };

/** Latest total across instances, or null when the plan or service reports nothing. */
async function latest(call: Call, path: string, id: string): Promise<number | null> {
  const end = new Date(), start = new Date(end.getTime() - 3_600_000);
  const series: any[] = await call(`${API}/metrics/${path}?resource=${encodeURIComponent(id)}&startTime=${start.toISOString()}&endTime=${end.toISOString()}&resolutionSeconds=300`);
  const totals = new Map<number, number>();
  for (const s of series) {
    const scale = SCALE[String(s.unit ?? "").toLowerCase()] ?? 1;
    for (const v of s.values) { const t = Date.parse(v.timestamp); totals.set(t, (totals.get(t) ?? 0) + v.value * scale); }
  }
  return totals.size ? totals.get(Math.max(...totals.keys()))! : null;
}

async function metrics(resource: Resource, call: Call): Promise<Partial<Resource>> {
  const out: Partial<Resource> = { metricsAt: new Date().toISOString(), metricsNote: null };
  const read = async (key: "cpu" | "memory" | "cpuLimit" | "memoryLimit", path: string) => {
    try { out[key] = await latest(call, path, resource.id); }
    catch (e) { out[key] = null; if (!key.endsWith("Limit")) out.metricsNote = (e as Error).message; }
  };
  await Promise.all([
    read("cpu", "cpu"), read("memory", "memory"),
    ...(resource.cpuLimit == null ? [read("cpuLimit", "cpu-limit")] : []),
    ...(resource.memoryLimit == null ? [read("memoryLimit", "memory-limit")] : []),
  ]);
  if (!out.metricsNote && out.cpu === null && out.memory === null) out.metricsNote = "Render reports no CPU or memory data for this resource or plan.";
  return out;
}

async function pages(call: Call, context: Context, path: string, key: string): Promise<any[]> {
  const items: any[] = [];
  let cursor = "";
  for (let page = 0; page < 10; page++) {
    const rows: any[] = await call(`${API}/${path}?limit=100${cursor}`);
    items.push(...rows.map((r) => r[key]));
    if (rows.length < 100) return items;
    cursor = `&cursor=${encodeURIComponent(rows[rows.length - 1].cursor)}`;
  }
  context.failed(key, `Showing the first 1000 ${path}.`);
  return items;
}

export const render: Adapter = {
  id: "render", name: "Render", tokenField: "token",
  help: "Create an API key in Render account settings. It covers every workspace you can access.",
  fields: [{ name: "token", label: "API key", secret: true, required: true }],
  metrics,
  async list(_values, call, context) {
    // Services are the core listing: if they can't be read, the account is unavailable.
    const services = await pages(call, context, "services", "service");
    const optional = (path: string, key: string, label: string) => pages(call, context, path, key)
      .catch((e: Error) => { context.failed(key, `${label} unavailable. ${e.message}`); return [] as any[]; });
    const [projects, owners, postgres, keyValue, workflows] = await Promise.all([
      optional("projects", "project", "Project names"), optional("owners", "owner", "Workspace names"),
      optional("postgres", "postgres", "Postgres databases"), optional("key-value", "keyValue", "Key Value stores"),
      optional("workflows", "workflow", "Workflows"),
    ]);
    const environments: any[] = projects.length
      ? await call(`${API}/environments?limit=100&projectId=${projects.map((p) => encodeURIComponent(p.id)).join(",")}`)
        .then((rows: any[]) => rows.map((r) => r.environment), () => { context.warn("Environment names are unavailable."); return []; })
      : [];
    const projectIdByEnv = new Map<string, string>(projects.flatMap((p) => (p.environmentIds ?? []).map((e: string) => [e, p.id] as [string, string])));
    const projectByEnv = new Map<string, string>(projects.flatMap((p) => (p.environmentIds ?? []).map((e: string) => [e, p.name] as [string, string])));
    const envName = new Map<string, string>(environments.map((e) => [e.id, e.name]));
    const workspace = new Map<string, string>(owners.map((o) => [o.id, o.name]));

    const base = (x: any, group: string) => {
      const ownerId = x.ownerId ?? x.owner?.id;
      return {
        id: x.id, group, name: x.name, projectId: projectIdByEnv.get(x.environmentId) ?? null, environmentId: x.environmentId ?? null, project: projectByEnv.get(x.environmentId) ?? null,
        environment: envName.get(x.environmentId) ?? x.environmentId ?? null,
        workspace: workspace.get(ownerId) ?? x.owner?.name ?? null, dashboardUrl: x.dashboardUrl ?? null,
        createdAt: iso(x.createdAt), updatedAt: iso(x.updatedAt), url: null as string | null,
      };
    };
    const datastore = (x: any, group: string, kind: string): Resource => ({
      ...base(x, group), kind, status: x.suspended === "suspended" ? "suspended" : DATASTORE[x.status] ?? "unknown",
      detail: words(x.status) || "Status not reported", region: x.region ?? null, plan: x.plan ?? null, metricsSupported: true,
    });

    const web: Resource[] = services.map((s) => {
      const d = s.serviceDetails ?? {};
      return {
        ...base(s, "service"), kind: words(s.type),
        status: s.suspended === "suspended" ? "suspended" : "unknown",
        detail: s.suspended === "suspended" ? "Suspended" : "Deploy status not checked yet",
        url: d.url ?? null, repo: repoUrl(s.repo), branch: s.branch ?? null, source: s.imagePath ?? null,
        region: d.region ?? null, plan: d.plan ?? null, metricsSupported: s.type !== "static_site" && s.type !== "cron_job",
      };
    });
    const all: Resource[] = [
      ...web,
      ...postgres.map((x) => datastore(x, "postgres", "postgres")),
      ...keyValue.map((x) => datastore(x, "keyValue", "key value")),
      ...workflows.map((x): Resource => ({ ...base(x, "workflow"), kind: "workflow", status: "unknown", detail: "Status not reported", region: x.region ?? null })),
    ];

    // Carry details and readings forward, then refresh as many as the request budget allows.
    for (const r of all) {
      const old = context.previous.get(r.id);
      if (!old) continue;
      const { cpu, cpuLimit, memory, memoryLimit, metricsAt, metricsNote } = old;
      Object.assign(r, { cpu, cpuLimit, memory, memoryLimit, metricsAt, metricsNote });
      if (r.group === "service") {
        const { deployments, deployedAt, domains, checkedAt } = old;
        Object.assign(r, { deployments, deployedAt, domains, checkedAt });
        if (r.status !== "suspended" && checkedAt) { r.status = old.status; r.detail = old.detail; }
      }
    }

    const queue = due(web, context);
    let skipped = 0;
    for (let i = 0; i < queue.length; i += 4) {
      if (context.remaining() < METRIC_RESERVE + 8) { skipped = queue.length - i; break; }
      await Promise.all(queue.slice(i, i + 4).map(async (r) => {
        const path = `${API}/services/${encodeURIComponent(r.id)}`;
        const hasDomains = r.kind === "web service" || r.kind === "static site";
        const [deploys, domains] = await Promise.allSettled([
          call(`${path}/deploys?limit=5`),
          hasDomains ? call(`${path}/custom-domains?limit=20`) : Promise.resolve([]),
        ]);
        if (domains.status === "fulfilled") r.domains = domains.value.map((d: any) => d.customDomain.name);
        if (deploys.status !== "fulfilled") { r.detail = "Deploy status unavailable"; return; }
        r.deployments = deploys.value.map(({ deploy: d }: any) => ({ id: d.id, status: words(d.status), at: iso(d.finishedAt ?? d.createdAt) }));
        r.deployedAt = r.deployments![0]?.at ?? null;
        const state: string = deploys.value[0]?.deploy?.status ?? "";
        if (r.status !== "suspended") { r.status = STATUS[state] ?? "unknown"; r.detail = state ? words(state) : "No deploys"; }
        if (domains.status === "fulfilled") r.checkedAt = new Date().toISOString();
      }));
    }
    if (skipped) context.warn(`${skipped} services still need deploy details. They are read in later syncs.`);

    const measurable = all.filter((r) => r.metricsSupported && r.status !== "suspended")
      .sort((a, b) => (a.metricsAt ?? "").localeCompare(b.metricsAt ?? ""));
    for (const r of measurable) {
      if (context.remaining() < 4) break;
      Object.assign(r, await metrics(r, call));
    }
    return all;
  },
};
