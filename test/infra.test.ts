import { afterEach, expect, it, vi } from "vitest";
import { infrastructure } from "../src/infra";

afterEach(() => vi.unstubAllGlobals());

it("reports unconnected providers without inventing data", async () => {
  const { providers } = await infrastructure({} as never, "24h", false);
  expect(providers.map((p) => p.status)).toEqual(["unconfigured", "unconfigured", "unconfigured"]);
  expect(providers.every((p) => p.metrics.length === 0)).toBe(true);
});

it("marks Vercel usage unsupported without hiding deployments, and caches", async () => {
  const fetch = vi.fn(async (url: string) => url.includes("billing")
    ? new Response("", { status: 403 })
    : Response.json({ deployments: [{ name: "site", state: "READY", created: Date.now() }] }));
  vi.stubGlobal("fetch", fetch);
  const env = { VERCEL_TOKEN: "t" } as never;
  const [vercel] = (await infrastructure(env, "7d", false)).providers;
  expect(vercel.metrics[0].value).toBe(1);
  expect(vercel.metrics.slice(1).map((m) => [m.value, m.state])).toEqual(Array(3).fill([null, "unsupported"]));
  await infrastructure(env, "7d", true);
  expect(fetch).toHaveBeenCalledTimes(2);
});
