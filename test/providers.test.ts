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
  expect((await sync(adapter("railway"), { token: "t" })).resources).toMatchObject([{ project: "Bot", kind: "production", status: "failed", url: null }]);
  stub(() => ({ errors: [{ message: "Not Authorized" }] }));
  await expect(sync(adapter("railway"), { token: "t" })).rejects.toThrow("Not Authorized");
});

it("keeps Cloudflare Workers when Pages is not permitted", async () => {
  stub((url) => url.includes("/pages/") ? 403 : { result: [{ id: "api" }] });
  const { resources, warnings } = await sync(adapter("cloudflare"), { token: "t", accountId: "abc" });
  expect(resources).toMatchObject([{ name: "api", kind: "Worker", status: "unknown" }]);
  expect(warnings[0]).toMatch(/Pages unavailable/);
});
