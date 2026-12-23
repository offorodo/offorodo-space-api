import { request } from "../infra";
import { cloudflare } from "./cloudflare";
import { deplexo } from "./deplexo";
import { railway } from "./railway";
import { render } from "./render";
import type { Adapter, Call, Resource } from "./types";
import { vercel } from "./vercel";

export const ADAPTERS: Adapter[] = [render, railway, vercel, cloudflare, deplexo];
/** Workers allow 50 outgoing requests per invocation on the free plan. */
const MAX_CALLS = 45;
/** How long a resource that disappeared stays listed. */
const KEEP_MISSING = 7 * 86_400_000;

const https = (url: string | null | undefined) => url && url.startsWith("https://") ? url : null;

export function caller(adapter: Adapter, values: Record<string, string>) {
  let calls = 0;
  const call: Call = async (url, init) => {
    if (++calls > MAX_CALLS) throw new Error("This account is too large to read in one pass.");
    return (await request(url, values[adapter.tokenField], init)).json();
  };
  return { call, remaining: () => Math.max(0, MAX_CALLS - calls) };
}

/** Reads the account and merges the answer with what was saved before. */
export async function sync(adapter: Adapter, values: Record<string, string>, previous: Resource[] = [], full = false): Promise<{ resources: Resource[]; warnings: string[] }> {
  const warnings = new Set<string>(), failed = new Set<string>();
  const { call, remaining } = caller(adapter, values);
  const found = await adapter.list(values, call, {
    previous: new Map(previous.map((r) => [r.id, r])), full, remaining,
    warn: (m) => warnings.add(m),
    failed: (group, m) => { failed.add(group); warnings.add(m); },
  });
  const now = new Date().toISOString();
  const resources: Resource[] = found.map((r) => ({
    ...r, url: https(r.url), dashboardUrl: https(r.dashboardUrl), repo: https(r.repo), sync: "current", lastSeenAt: now,
  }));
  const seen = new Set(resources.map((r) => r.id));
  for (const old of previous) {
    if (seen.has(old.id)) continue;
    // Absence only means something when the listing was read completely.
    if (failed.has(old.group)) resources.push({ ...old, sync: old.sync === "missing" ? "missing" : "stale" });
    else if (!full && Date.now() - Date.parse(old.lastSeenAt ?? now) < KEEP_MISSING) resources.push({ ...old, sync: "missing" });
  }
  return { resources, warnings: [...warnings] };
}
