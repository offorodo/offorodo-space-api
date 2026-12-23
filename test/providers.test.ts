import { afterEach, expect, it, vi } from "vitest";
import { ADAPTERS, sync } from "../src/providers";

afterEach(() => vi.unstubAllGlobals());
const adapter = (id: string) => ADAPTERS.find((a) => a.id === id)!;
const stub = (answer: (url: string) => unknown) => vi.stubGlobal("fetch", vi.fn(async (url: string) => {
  const body = answer(url);
  return body === 403 ? new Response("", { status: 403 }) : Response.json(body);
}));

it("maps Vercel projects", async () => {
  stub((url) => url.includes("/teams/") ? { slug: "acme" } : { projects: [{ id: "p1", name: "site", targets: { production: { readyState: "READY", alias: ["site.example"] } } }], pagination: {} });
  const { resources } = await sync(adapter("vercel"), { token: "t", teamId: "team_1" });
  expect(resources).toMatchObject([{ status: "live", url: "https://site.example", dashboardUrl: "https://vercel.com/acme/site" }]);
});

it("maps one Railway resource per environment and surfaces GraphQL errors", async () => {
  const edges = (...n: unknown[]) => ({ edges: n.map((node) => ({ node })) });
  stub(() => ({ data: { projects: { pageInfo: { hasNextPage: false }, ...edges({ id: "p", name: "Bot", environments: edges({ id: "e1", name: "production" }),
    services: edges({ id: "s", name: "worker", serviceInstances: edges({ environmentId: "e1", latestDeployment: { status: "CRASHED" } }) }) }) } } }));
  expect((await sync(adapter("railway"), { token: "t" })).resources).toMatchObject([{ project: "Bot", kind: "service", environment: "production", status: "failed", url: null }]);
  stub(() => ({ errors: [{ message: "Not Authorized" }] }));
  await expect(sync(adapter("railway"), { token: "t" })).rejects.toThrow("Railway denied access");
});

it("keeps Cloudflare Workers when Pages is not permitted", async () => {
  stub((url) => url.includes("/pages/") ? 403 : url.includes("/workers/scripts") ? { result: [{ id: "api" }] } : url.includes("/r2/") ? { result: { buckets: [] } } : { result: [] });
  const { resources, warnings } = await sync(adapter("cloudflare"), { token: "t", accountId: "abc" });
  expect(resources).toMatchObject([{ name: "api", kind: "Worker", status: "unknown" }]);
  expect(warnings[0]).toMatch(/Pages unavailable/);
});

const service = (id: string) => ({ service: { id, name: id, type: "web_service", updatedAt: "2026-01-01T00:00:00Z", repo: "https://github.com/o/r", branch: "main", serviceDetails: {} } });
const renderStub = (url: string) => {
  if (url.includes("/metrics/cpu-limit")) return [{ values: [{ timestamp: "2026-01-01T00:00:00Z", value: 0.5 }] }];
  if (url.includes("/metrics/memory")) return [{ unit: "GB", values: [{ timestamp: "2026-01-01T00:00:00Z", value: 0.2 }] }];
  if (url.includes("/metrics/cpu")) return [{ values: [{ timestamp: "2026-01-01T00:00:00Z", value: 0.1 }] }, { values: [{ timestamp: "2026-01-01T00:00:00Z", value: 0.1 }] }];
  if (url.includes("/deploys")) return [{ deploy: { id: "dep1", status: "live", finishedAt: "2026-01-02T00:00:00Z" } }];
  if (url.includes("/custom-domains")) return [{ customDomain: { name: "shop.example" } }];
  if (url.includes("/postgres?")) return [{ postgres: { id: "dpg1", name: "db", status: "available", plan: "free", owner: { id: "o", name: "Me" } } }];
  if (url.includes("/services?")) return [service("srv1")];
  return [];
};

it("discovers Render services and databases with repository, domains, deploys and usage", async () => {
  stub(renderStub);
  const { resources } = await sync(adapter("render"), { token: "t" });
  expect(resources).toMatchObject([
    { id: "srv1", status: "live", repo: "https://github.com/o/r", branch: "main", domains: ["shop.example"], deployedAt: "2026-01-02T00:00:00.000Z", cpu: 0.2, cpuLimit: 0.5, memory: 200_000_000 },
    { id: "dpg1", kind: "postgres", status: "live", workspace: "Me" },
  ]);
});

it("reuses recent details until a full rescan", async () => {
  stub(renderStub);
  const first = await sync(adapter("render"), { token: "t" });
  const count = () => vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/deploys")).length;
  stub(renderStub);
  const second = await sync(adapter("render"), { token: "t" }, first.resources);
  expect(count()).toBe(0);
  expect(second.resources[0]).toMatchObject({ status: "live", domains: ["shop.example"] });
  await sync(adapter("render"), { token: "t" }, first.resources, true);
  expect(count()).toBe(1);
});

it("marks vanished resources missing, but only stale when their listing failed", async () => {
  stub(renderStub);
  const first = await sync(adapter("render"), { token: "t" });
  stub((url) => url.includes("/postgres?") ? 403 : url.includes("/services?") ? [] : []);
  const second = await sync(adapter("render"), { token: "t" }, first.resources);
  expect(second.resources.map((r) => [r.id, r.sync])).toEqual([["srv1", "missing"], ["dpg1", "stale"]]);
  expect(second.warnings.join()).toMatch(/Postgres databases unavailable.*403/);
  const rescanned = await sync(adapter("render"), { token: "t" }, second.resources, true);
  expect(rescanned.resources.map((r) => r.id)).toEqual(["dpg1"]);
});

it("follows Render cursors across pages", async () => {
  stub((url) => url.includes("/services?") ? url.includes("cursor=c99") ? [service("last")]
    : Array.from({ length: 100 }, (_, i) => ({ ...service(`s${i}`), cursor: `c${i}` })) : []);
  const { resources, warnings } = await sync(adapter("render"), { token: "t" });
  expect(resources).toHaveLength(101);
  expect(warnings.join()).toMatch(/later syncs/);
  expect(vi.mocked(fetch).mock.calls.length).toBeLessThanOrEqual(45);
});

it("discovers every Cloudflare account and its resource types", async () => {
  stub((url) => url.includes("/accounts?") ? { result: [{ id: "a1", name: "Me" }] }
    : url.includes("/workers/scripts") ? { result: [{ id: "api" }] }
    : url.includes("/workers/domains") ? { result: [{ service: "api", hostname: "api.example" }] }
    : url.includes("/pages/") ? { result: [{ name: "site", production_branch: "main", source: { config: { owner: "o", repo_name: "site" } } }] }
    : url.includes("/d1/") ? { result: [{ uuid: "d", name: "db" }] }
    : url.includes("/kv/") ? { result: [{ id: "k", title: "cache" }] }
    : url.includes("/r2/") ? { result: { buckets: [{ name: "files" }] } }
    : { result: [{ id: "z", name: "example.com", status: "active" }] });
  const { resources } = await sync(adapter("cloudflare"), { token: "t" });
  expect(resources.map((r) => r.group).sort()).toEqual(["d1", "kv", "pages", "r2", "worker", "zone"]);
  expect(resources.find((r) => r.group === "worker")).toMatchObject({ url: "https://api.example", workspace: "Me" });
  expect(resources.find((r) => r.group === "pages")).toMatchObject({ repo: "https://github.com/o/site", branch: "main" });
});

it("reads Railway workspaces, repositories and storage, and survives refused storage", async () => {
  const edges = (...n: unknown[]) => ({ edges: n.map((node) => ({ node })) });
  let refuse = false;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body));
    if (query.includes("apiToken")) return Response.json({ data: { apiToken: { workspaces: [{ id: "w1", name: "Team" }] } } });
    if (refuse && query.includes("volumes")) return Response.json({ errors: [{ message: "Not Authorized" }] });
    return Response.json({ data: { projects: { pageInfo: { hasNextPage: false }, ...edges({ id: "p", name: "Bot", environments: edges(), buckets: query.includes("buckets") ? edges({ id: "b", name: "media" }) : undefined,
      services: edges({ id: "s", name: "web", serviceInstances: edges({ environmentId: "e", source: { repo: "o/bot" }, latestDeployment: { id: "d", status: "SUCCESS", meta: { branch: "dev" } }, domains: { customDomains: [{ domain: "bot.example" }], serviceDomains: [] } }) }) }) } } });
  }));
  const first = await sync(adapter("railway"), { token: "t" });
  expect(first.resources).toMatchObject([{ workspace: "Team", repo: "https://github.com/o/bot", branch: "dev", domains: ["bot.example"], status: "live" }, { kind: "bucket" }]);
  refuse = true;
  const second = await sync(adapter("railway"), { token: "t" }, first.resources);
  expect(second.resources.map((r) => r.sync)).toEqual(["current", "stale"]);
});

it("maps Deplexo apps with their address", async () => {
  stub((url) => url.endsWith("/me") ? { apps: [{ id: "a1", name: "bot", status: "stopped" }] } : { url: "https://bot.example", repoUrl: "https://github.com/o/r" });
  const { resources } = await sync(adapter("deplexo"), { token: "dplx_t" });
  expect(resources).toMatchObject([{ id: "a1", status: "suspended", url: "https://bot.example", repo: "https://github.com/o/r" }]);
});
