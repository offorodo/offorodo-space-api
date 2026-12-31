/** Owner infrastructure usage, read from official provider APIs. No value is ever estimated. */
import type { Env } from "./index";

type State = "live" | "delayed" | "unavailable" | "unsupported";
type Point = [number, number];
export type Metric = { key: string; label: string; unit: string; value: number | null; limit: number | null; state: State; series: Point[]; note?: string };
export type Provider = { id: string; name: string; status: "ok" | "partial" | "unavailable" | "unconfigured"; updated_at: string | null; message?: string; metrics: Metric[]; items: { label: string; status: string; time: string | null }[]; warnings: string[] };
export type Range = "24h" | "7d" | "30d";

const HOURS: Record<Range, number> = { "24h": 24, "7d": 168, "30d": 720 };
const TTL = 5 * 60_000, MIN_REFRESH = 60_000;
const cache = new Map<string, { at: number; data: Provider }>();

const metric = (key: string, label: string, unit: string, value: number | null, more: Partial<Metric> = {}): Metric =>
  ({ key, label, unit, value, limit: null, state: value === null ? "unavailable" : "live", series: [], ...more });
const sum = (points: Point[]) => points.reduce((t, p) => t + p[1], 0);

export async function request(url: string, token: string, init: RequestInit = {}) {
  const res = await fetch(url, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, signal: AbortSignal.timeout(6000) });
  if (res.status === 429) throw new Error("Rate limited by the provider.");
  if (res.status === 401) throw new Error("The provider rejected the key (401). Replace it.");
  if (res.status === 403) throw new Error("The key or plan doesn't permit this (403).");
  if (!res.ok) throw new Error(`The provider returned ${res.status}.`);
  return res;
}

/** Manual limits for plans whose API does not report them, e.g. {"vercel.invocations":1000000}. */
function limits(env: Env): Record<string, number> {
  try { return JSON.parse(env.INFRA_LIMITS || "{}"); } catch { return {}; }
}

function blank(id: string, name: string, message?: string): Provider {
  return { id, name, status: message ? "unconfigured" : "ok", updated_at: null, message, metrics: [], items: [], warnings: [] };
}

async function cloudflare(env: Env, hours: number): Promise<Provider> {
  const out = blank("cloudflare", "Cloudflare Workers");
  const end = new Date(), start = new Date(end.getTime() - hours * 3_600_000);
  const bucket = hours <= 24 ? "datetimeHour" : "date";
  const script = env.CF_SCRIPT_NAME ? ", scriptName: $script" : "";
  const query = `query($account: string!, $start: Time!, $end: Time!, $today: Time!${script ? ", $script: string!" : ""}) { viewer { accounts(filter: {accountTag: $account}) {
    series: workersInvocationsAdaptive(limit: 1000, filter: {datetime_geq: $start, datetime_leq: $end${script}}) { sum { requests errors } dimensions { ${bucket} } }
    total: workersInvocationsAdaptive(limit: 1, filter: {datetime_geq: $start, datetime_leq: $end${script}}) { quantiles { cpuTimeP50 cpuTimeP99 } }
    today: workersInvocationsAdaptive(limit: 1, filter: {datetime_geq: $today, datetime_leq: $end}) { sum { requests } } } } }`;
  const today = `${end.toISOString().slice(0, 10)}T00:00:00Z`;
  const body = await (await request("https://api.cloudflare.com/client/v4/graphql", env.CF_API_TOKEN!, { method: "POST", body: JSON.stringify({ query, variables: { account: env.CF_ACCOUNT_ID, start: start.toISOString(), end: end.toISOString(), today, script: env.CF_SCRIPT_NAME } }) })).json() as any;
  const account = body.data?.viewer?.accounts?.[0];
  if (body.errors?.length || !account) throw new Error(body.errors?.[0]?.message ?? "Account not found.");
  const series = (field: string): Point[] => account.series.map((r: any) => [Date.parse(r.dimensions[bucket]), r.sum[field]] as Point).sort((a: Point, b: Point) => a[0] - b[0]);
  const requests = series("requests"), errors = series("errors"), q = account.total[0]?.quantiles;
  const free = env.CF_PLAN === "free";
  const delayed = { state: "delayed" as const };
  out.metrics = [
    metric("requests", "Requests", "count", sum(requests), { ...delayed, series: requests }),
    metric("requests_today", "Requests today (UTC, all Workers)", "count", account.today[0]?.sum.requests ?? 0, { ...delayed, limit: free ? 100_000 : null }),
    metric("errors", "Errors", "count", sum(errors), { ...delayed, series: errors }),
    metric("cpu_p50", "CPU time, median", "ms", q ? q.cpuTimeP50 / 1000 : null, q ? delayed : {}),
    metric("cpu_p99", "CPU time, 99th percentile", "ms", q ? q.cpuTimeP99 / 1000 : null, q ? { ...delayed, limit: free ? 10 : null } : {}),
  ];
  out.metrics.push(...await d1Rows(env, end, free));
  if (sum(errors) > 0) out.warnings.push(`${sum(errors)} Worker errors in this period.`);
  return out;
}

/** Today's D1 rows across the account, as the daily limits count them. A failure leaves the Workers figures intact. */
async function d1Rows(env: Env, end: Date, free: boolean): Promise<Metric[]> {
  const query = `query($account: string!, $day: Date!) { viewer { accounts(filter: {accountTag: $account}) {
    d1AnalyticsAdaptiveGroups(limit: 1, filter: {date_geq: $day, date_leq: $day}) { sum { rowsRead rowsWritten } } } } }`;
  let used: { rowsRead: number; rowsWritten: number } | null = null;
  try {
    const body = await (await request("https://api.cloudflare.com/client/v4/graphql", env.CF_API_TOKEN!, { method: "POST", body: JSON.stringify({ query, variables: { account: env.CF_ACCOUNT_ID, day: end.toISOString().slice(0, 10) } }) })).json() as any;
    const account = body.data?.viewer?.accounts?.[0];
    if (!body.errors?.length && account) used = account.d1AnalyticsAdaptiveGroups?.[0]?.sum ?? { rowsRead: 0, rowsWritten: 0 };
  } catch { /* reported as unavailable below */ }
  const row = (key: string, label: string, value: number | null, limit: number) =>
    metric(key, label, "count", value, { limit: free ? limit : null, ...(value === null ? {} : { state: "delayed" as const }) });
  return [
    row("d1_rows_read", "D1 rows read today (UTC)", used?.rowsRead ?? null, 5_000_000),
    row("d1_rows_written", "D1 rows written today (UTC)", used?.rowsWritten ?? null, 100_000),
  ];
}

async function render(env: Env, hours: number): Promise<Provider> {
  const out = blank("render", "Render");
  const api = "https://api.render.com/v1", token = env.RENDER_API_KEY!;
  const list = await (await request(`${api}/services?limit=20`, token)).json() as any[];
  const all = list.map((x) => x.service).filter((s) => s.type !== "static_site");
  const service = all.find((s) => s.id === env.RENDER_SERVICE_ID) ?? all[0];
  out.items = list.map(({ service: s }) => ({ label: s.name, status: s.suspended === "suspended" ? "suspended" : "active", time: s.updatedAt ?? null }));
  if (!service) return out;
  const end = new Date(), start = new Date(end.getTime() - hours * 3_600_000);
  const window = `resource=${service.id}&startTime=${start.toISOString()}&endTime=${end.toISOString()}&resolutionSeconds=${hours <= 24 ? 900 : hours <= 168 ? 3600 : 21600}`;
  // Each metric fails on its own: availability depends on the service and workspace plan.
  const units: Record<string, string> = {}; // as the API reports them
  const read = async (path: string): Promise<Point[]> => {
    const rows = await (await request(`${api}/metrics/${path}?${window}`, token)).json() as any[];
    const totals = new Map<number, number>();
    if (rows[0]?.unit) units[path] = rows[0].unit;
    for (const row of rows) for (const v of row.values) { const t = Date.parse(v.timestamp); totals.set(t, (totals.get(t) ?? 0) + v.value); }
    return [...totals].sort((a, b) => a[0] - b[0]);
  };
  const specs: [string, string, string, string, string?, boolean?][] = [
    ["cpu", "CPU", "cores", "cpu", "cpu-limit"], ["memory", "RAM", "bytes", "memory", "memory-limit"],
    ["disk", "Disk", "bytes", "disk-usage", "disk-capacity"], ["http", "HTTP requests", "count", "http-requests", undefined, true],
    ["bandwidth", "Outbound bandwidth", "", "bandwidth", undefined, true],
  ];
  out.metrics = await Promise.all(specs.map(async ([key, label, unit, path, cap, total]) => {
    const name = `${label} (${service.name})`;
    try {
      const points = await read(path);
      if (!points.length) return metric(key, name, unit, null, { note: "No data for this service or plan." });
      const limit = cap ? (await read(cap).catch(() => [] as Point[])).at(-1)?.[1] ?? null : null;
      return metric(key, name, total ? (path === "bandwidth" ? units[path] ?? "" : unit) : unit, total ? sum(points) : points.at(-1)![1], { limit, series: points });
    } catch (e) { return metric(key, name, unit, null, { note: (e as Error).message }); }
  }));
  return out;
}

async function vercel(env: Env, hours: number): Promise<Provider> {
  const out = blank("vercel", "Vercel");
  const token = env.VERCEL_TOKEN!, team = env.VERCEL_TEAM_ID ? `&teamId=${env.VERCEL_TEAM_ID}` : "";
  const since = Date.now() - hours * 3_600_000;
  const project = env.VERCEL_PROJECT_ID ? `&projectId=${env.VERCEL_PROJECT_ID}` : "";
  const list = (await (await request(`https://api.vercel.com/v6/deployments?limit=100${project}${team}`, token)).json() as any).deployments as any[];
  out.items = list.slice(0, 5).map((d) => ({ label: d.name, status: String(d.readyState ?? d.state).toLowerCase(), time: new Date(d.created).toISOString() }));
  const recent: Point[] = list.filter((d) => d.created >= since).map((d) => [d.created, 1] as Point).reverse();
  out.metrics = [metric("deployments", "Deployments", "count", recent.length, list.length === 100 && recent.length === 100 ? { note: "At least 100." } : {})];
  if (out.items[0]?.status === "error") out.warnings.push("The latest deployment failed.");
  // Usage comes from billing charges, which Vercel only reports for paid teams.
  let charges: any[] | null = null, reason = "";
  try {
    const res = await request(`https://api.vercel.com/v1/billing/charges?from=${new Date(since).toISOString()}&to=${new Date().toISOString()}${team}`, token);
    charges = (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) { reason = `${(e as Error).message} Usage needs a paid Vercel team.`; }
  for (const [key, label, match] of [["bandwidth", "Data transfer", /data transfer|bandwidth/i], ["invocations", "Function invocations", /invocation/i], ["execution", "Function execution", /active cpu|duration|execution/i]] as const) {
    const rows = charges?.filter((c) => match.test(c.ServiceName)) ?? [];
    const units = new Set(rows.map((c) => c.ConsumedUnit));
    out.metrics.push(rows.length && units.size === 1
      ? metric(key, label, String(rows[0].ConsumedUnit), rows.reduce((t, c) => t + Number(c.ConsumedQuantity || 0), 0), { state: "delayed" })
      : metric(key, label, "", null, { state: charges ? "unavailable" : "unsupported", note: reason || "No single-unit charge reported." }));
  }
  return out;
}

/** Drop cached answers after a key changes. */
export const forgetUsage = () => cache.clear();

export async function infrastructure(env: Env, range: Range, refresh: boolean) {
  const sources = [
    ["vercel", "Vercel", vercel, env.VERCEL_TOKEN, "VERCEL_TOKEN"],
    ["cloudflare", "Cloudflare Workers", cloudflare, env.CF_API_TOKEN && env.CF_ACCOUNT_ID, "CF_API_TOKEN and CF_ACCOUNT_ID"],
    ["render", "Render", render, env.RENDER_API_KEY, "RENDER_API_KEY"],
  ] as const;
  const extra = limits(env);
  const providers = await Promise.all(sources.map(async ([id, name, load, configured, secrets]) => {
    if (!configured) return blank(id, name, `Not connected. Add ${secrets} under Connections.`);
    const key = `${id}:${range}`, hit = cache.get(key);
    if (hit && Date.now() - hit.at < (refresh ? MIN_REFRESH : TTL)) return hit.data;
    let data: Provider;
    try {
      data = await load(env, HOURS[range]);
      data.updated_at = new Date().toISOString();
      if (data.metrics.some((m) => m.state === "unavailable")) data.status = "partial";
      for (const m of data.metrics) {
        m.limit ??= extra[`${id}.${m.key}`] ?? null;
        if (m.limit && m.value !== null && m.value / m.limit >= 0.8) data.warnings.push(`${m.label} is at ${Math.round((m.value / m.limit) * 100)}% of its limit.`);
      }
    } catch (e) {
      const message = (e as Error).message;
      // Keep the last good answer, clearly marked as old.
      data = hit?.data.updated_at
        ? { ...hit.data, message: `Showing earlier data. ${message}`, metrics: hit.data.metrics.map((m) => m.value === null ? m : { ...m, state: "delayed" as const }) }
        : { ...blank(id, name), status: "unavailable", message };
    }
    cache.set(key, { at: Date.now(), data });
    return data;
  }));
  return { range, providers };
}
