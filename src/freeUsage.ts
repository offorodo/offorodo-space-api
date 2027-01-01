/** Free plan usage for one connected account. `used` stays null when the provider's API doesn't give it. */
import { request } from "./infra";
import type { Resource } from "./providers/types";

export type Item = { id: string; label: string; used: number | null; max: number; unit: string; resetsAt: string | null; note?: string };
type Values = Record<string, string>;
const GB = 1e9;

export async function freeUsage(provider: string, values: Values, resources: Resource[]): Promise<Item[]> {
  const now = new Date(), y = now.getUTCFullYear(), m = now.getUTCMonth();
  const day = new Date(Date.UTC(y, m, now.getUTCDate())), month = new Date(Date.UTC(y, m, 1));
  const daily = new Date(day.getTime() + 86_400_000).toISOString(), monthly = new Date(Date.UTC(y, m + 1, 1)).toISOString();
  const get = async (url: string, init?: RequestInit): Promise<any> => (await request(url, values.token, init)).json();
  const item = (id: string, label: string, max: number, unit: string, resetsAt: string | null, used: number | null = null, note?: string): Item =>
    ({ id, label, max, unit, resetsAt, used, note });
  /** Fills one group of items, and records why if the provider refuses. */
  const fill = async (items: Item[], read: () => Promise<void>) => {
    try { await read(); } catch (e) { for (const i of items) if (i.used === null) i.note = (e as Error).message; }
  };
  const size = (kind: string) => {
    const got = resources.filter((r) => r.kind === kind && r.sizeBytes != null);
    return got.length ? got.reduce((t, r) => t + r.sizeBytes!, 0) / GB : null;
  };

  if (provider === "render") {
    const api = "https://api.render.com/v1";
    const out = [item("bw", "Bandwidth", 5, "GB", monthly), item("hours", "Instance hours", 750, "h", monthly), item("build", "Build minutes", 500, "min", monthly)];
    await fill([out[0]], async () => {
      const services: any[] = (await get(`${api}/services?limit=20`)).map((r: any) => r.service).filter((s: any) => s.type === "web_service" || s.type === "static_site");
      const scale: Record<string, number> = { b: 1 / GB, bytes: 1 / GB, kb: 1e-6, mb: 1e-3, gb: 1 };
      let total = 0;
      for (const s of services) {
        const series: any[] = await get(`${api}/metrics/bandwidth?resource=${s.id}&startTime=${month.toISOString()}&endTime=${now.toISOString()}`);
        for (const row of series) {
          const k = scale[String(row.unit).toLowerCase()];
          if (k === undefined) throw new Error(`Unknown bandwidth unit: ${row.unit}`);
          for (const v of row.values) total += v.value * k;
        }
      }
      out[0].used = total;
      out[0].note = `${services.length} services, from the history Render returns`;
    });
    // Render has no usage total, so hours and build minutes are worked out from its records.
    const free = async () => (await get(`${api}/services?limit=20`)).map((r: any) => r.service)
      .filter((x: any) => x.type === "web_service" && x.serviceDetails?.plan === "free").slice(0, 8);
    await fill([out[1]], async () => {
      let hours = 0;
      for (const x of await free()) {
        const series: any[] = await get(`${api}/metrics/instance-count?resource=${x.id}&startTime=${month.toISOString()}&endTime=${now.toISOString()}&resolutionSeconds=3600`);
        for (const row of series) for (const v of row.values) hours += v.value;
      }
      out[1].used = hours;
      out[1].note = "Estimate from hourly instance counts";
    });
    await fill([out[2]], async () => {
      let ms = 0;
      const all: any[] = (await get(`${api}/services?limit=20`)).map((r: any) => r.service).slice(0, 8);
      for (const x of all) {
        for (const { deploy: d } of await get(`${api}/services/${x.id}/deploys?limit=100&createdAfter=${month.toISOString()}`)) {
          const from = d.startedAt ?? d.createdAt;
          if (d.finishedAt) ms += Date.parse(d.finishedAt) - Date.parse(from);
        }
      }
      out[2].used = ms / 60_000;
      out[2].note = "Estimate from deploy times";
    });
    await fill([], async () => {
      for (const { postgres: p } of await get(`${api}/postgres?limit=20`)) {
        if (p.plan !== "free") continue;
        const created = Date.parse(p.createdAt);
        out.push(item(`db_${p.id}`, `Database ${p.name}: days old`, 30, "days", new Date(created + 30 * 86_400_000).toISOString(), Math.floor((now.getTime() - created) / 86_400_000), "Expires, does not reset"));
      }
    });
    return out;
  }
  if (provider === "vercel") {
    const team = values.teamId ? `&teamId=${encodeURIComponent(values.teamId)}` : "";
    const out = [item("deploys", "Deployments today", 100, "", daily), item("bw", "Data transfer", 100, "GB", null), item("cpu", "Active CPU", 4, "h", null), item("calls", "Function calls", 1_000_000, "", null)];
    await fill([out[0]], async () => { out[0].used = (await get(`https://api.vercel.com/v6/deployments?limit=100&since=${day.getTime()}${team}`)).deployments.length; });
    return out;
  }
  if (provider === "cloudflare") {
    const out = [item("req", "Worker requests", 100_000, "", daily), item("cpu", "CPU per request (p99)", 10, "ms", null),
      item("read", "D1 rows read", 5_000_000, "", daily), item("write", "D1 rows written", 100_000, "", daily), item("d1", "D1 storage", 5, "GB", null, size("D1 database"))];
    const gql = async (query: string) => {
      const body = await get("https://api.cloudflare.com/client/v4/graphql", { method: "POST", body: JSON.stringify({ query, variables: { a: values.accountId, t: day.toISOString(), d: day.toISOString().slice(0, 10) } }) });
      const account = body.data?.viewer?.accounts?.[0];
      if (body.errors?.length || !account) throw new Error(body.errors?.[0]?.message ?? "Account not found.");
      return account;
    };
    await fill(out.slice(0, 2), async () => {
      const a = await gql(`query($a: string!, $t: Time!) { viewer { accounts(filter: {accountTag: $a}) { w: workersInvocationsAdaptive(limit: 1, filter: {datetime_geq: $t}) { sum { requests } quantiles { cpuTimeP99 } } } } }`);
      out[0].used = a.w[0]?.sum.requests ?? 0;
      out[1].used = a.w[0] ? a.w[0].quantiles.cpuTimeP99 / 1000 : null;
    });
    await fill(out.slice(2, 4), async () => {
      const a = await gql(`query($a: string!, $d: Date!) { viewer { accounts(filter: {accountTag: $a}) { d: d1AnalyticsAdaptiveGroups(limit: 1, filter: {date_geq: $d}) { sum { rowsRead rowsWritten } } } } }`);
      out[2].used = a.d[0]?.sum.rowsRead ?? 0;
      out[3].used = a.d[0]?.sum.rowsWritten ?? 0;
    });
    return out;
  }
  if (provider === "railway") {
    const out = [item("credit", "Usage credit", 5, "USD", null), item("vol", "Volume storage", 0.5, "GB", null, size("volume"))];
    await fill([out[0]], async () => {
      const query = async (q: string, variables = {}) => {
        const body = await get("https://backboard.railway.com/graphql/v2", { method: "POST", body: JSON.stringify({ query: q, variables }) });
        if (body.errors?.length) throw new Error(body.errors[0].message);
        return body.data;
      };
      const id = (await query("query { apiToken { workspaces { id } } }")).apiToken.workspaces[0]?.id;
      const c = (await query("query($id: String!) { workspace(workspaceId: $id) { customer { currentUsage creditBalance isTrialing billingPeriod { start end } } } }", { id })).workspace.customer;
      if (c.isTrialing) {
        // The trial is a one-time $5, so what is gone is $5 minus the balance, and nothing resets.
        out[0].used = Math.max(0, 5 - c.creditBalance);
        out[0].note = `Trial credit, does not reset. $${c.creditBalance.toFixed(2)} left`;
      } else {
        out[0].used = c.currentUsage;
        out[0].resetsAt = c.billingPeriod?.end ?? null;
      }
    });
    return out;
  }
  if (provider === "deplexo") {
    const api = "https://deplexo.com/user/api/v1";
    const out = [item("bw", "Data transfer", 100, "GB", monthly), item("build", "Build minutes", 100, "min", monthly)];
    await fill(out, async () => {
      const u = (await get(`${api}/usage`))?.aggregate;
      if (!u) throw new Error("Deplexo returned no usage.");
      const MiB = 1024 ** 2;
      if (u.memBytes != null && u.memLimitBytes) out.push(item("ram", "RAM now", u.memLimitBytes / MiB, "MiB", null, u.memBytes / MiB));
      if (u.cpuPct != null) out.push(item("cpu", "CPU now", 100, "%", null, u.cpuPct));
      if (u.totalApps != null) out.push(item("apps", "Apps", 1, "", null, u.totalApps, `${u.liveCount ?? 0} running`));
    });
    return out;
  }
  return [];
}
