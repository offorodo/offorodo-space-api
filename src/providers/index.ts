import { request } from "../infra";
import { cloudflare } from "./cloudflare";
import { railway } from "./railway";
import { render } from "./render";
import type { Adapter, Call, Resource } from "./types";
import { vercel } from "./vercel";

export const ADAPTERS: Adapter[] = [render, railway, vercel, cloudflare];
/** Workers allow 50 outgoing requests per invocation on the free plan. */
const MAX_CALLS = 45;

const https = (url: string | null) => url && url.startsWith("https://") ? url : null;

export async function sync(adapter: Adapter, values: Record<string, string>): Promise<{ resources: Resource[]; warnings: string[] }> {
  let calls = 0;
  const warnings: string[] = [];
  const call: Call = async (url, init) => {
    if (++calls > MAX_CALLS) throw new Error("This account is too large to read in one pass.");
    return (await request(url, values[adapter.tokenField], init)).json();
  };
  const resources = await adapter.list(values, call, (m) => warnings.push(m));
  return { resources: resources.map((r) => ({ ...r, url: https(r.url), dashboardUrl: https(r.dashboardUrl) })), warnings };
}
