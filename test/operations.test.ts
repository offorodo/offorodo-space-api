import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker, { sha256 } from "../src/index";
import { cloudflareOperator } from "../src/operations/cloudflare";
import { client } from "../src/operations/http";
import { railwayOperator } from "../src/operations/railway";
import { vercelOperator } from "../src/operations/vercel";

const origin = "https://space.example";
let db: DatabaseSync, env: any;
afterEach(() => vi.unstubAllGlobals());
beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
  env = { SECRETS_KEY: "k".repeat(32), ALLOWED_ORIGINS: origin, DB: { prepare(sql: string) {
    let v: any[] = [];
    const s = { bind(...n: any[]) { v = n; return s; }, async all() { return { results: db.prepare(sql).all(...v) }; },
      async first() { return db.prepare(sql).get(...v) ?? null; }, async run() { return { meta: { changes: Number(db.prepare(sql).run(...v).changes) } }; } };
    return s;
  } } };
  db.prepare("INSERT INTO users (id,email,username,role) VALUES ('u1','u1@example.test','u1','owner')").run();
  db.prepare("INSERT INTO sessions (id,user_id,token_hash,csrf_hash,csrf_token,expires_at) VALUES ('s','u1',?,?,'csrf','2999-01-01T00:00:00Z')").run(await sha256("u1"), await sha256("csrf"));
});

async function call(path: string, body?: unknown, csrf = "csrf") {
  const res = await worker.fetch(new Request(`https://api.example/api/v1/infrastructure/${path}`, {
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { "Content-Type": "application/json", Origin: origin, "X-CSRF-Token": csrf, Cookie: "__Host-os_session=u1" },
  }), env);
  return { status: res.status, ...(await res.json() as any) };
}

/** A fake Render with one web service. `post` answers every write. */
function render(post: () => Response | Promise<Response> = () => new Response(null, { status: 202 })) {
  const state = { suspended: "not_suspended", deploy: "build_in_progress" };
  const writes: { url: string; auth: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    if (init.method && init.method !== "GET") { writes.push({ url, auth: (init.headers as any).authorization }); return post(); }
    const service = { id: "srv1", name: "api", type: "web_service", suspended: state.suspended, suspenders: ["user"], serviceDetails: {} };
    if (url.includes("/services?")) return Response.json([{ service }]);
    if (url.endsWith("/services/srv1")) return Response.json(service);
    if (url.includes("/deploys/dep2")) return Response.json({ id: "dep2", status: state.deploy });
    if (url.includes("/deploys")) return Response.json([{ deploy: { id: "dep1", status: "live", commit: { id: "abcdef123" } } }]);
    return Response.json([]);
  }));
  return { state, writes };
}

async function connect(label = "Main", token = "tok-main") {
  const response = await call("accounts", { provider: "render", label, values: { token } });
  expect(response.status, `connect account failed: ${JSON.stringify(response)}`).toBe(201);
  const account = response.data.accounts.find((a: any) => a.label === label).id;
  await call(`accounts/${account}/inventory`);
  return account as string;
}
let n = 0;
const run = (account: string, action: string, more: Record<string, unknown> = {}) =>
  call("operations", { account, resource: "srv1", action, key: `request-key-${n++}`, ...more });
const recheck = async (id: string) => { db.exec("UPDATE infra_operations SET checked_at=NULL"); return (await call(`operations/${id}`)).data; };

it("lists the target and only the actions that fit the current state", async () => {
  const fake = render();
  const account = await connect("Main", "tok-main");
  const { data } = await call(`accounts/${account}/actions?resource=srv1`);
  expect(data.target).toMatchObject({ provider: "render", account: "Main", service: "api" });
  expect(data.actions.map((a: any) => a.id)).toEqual(["suspend", "restart", "deploy", "deploy.clean", "redeploy"]);
  fake.state.suspended = "suspended";
  expect((await call(`accounts/${account}/actions?resource=srv1`)).data.actions.map((a: any) => a.id)).toEqual(["resume"]);
  expect((await run(account, "restart")).status).toBe(409);
});

it("requires CSRF and typed confirmation before touching the provider", async () => {
  const fake = render();
  const account = await connect();
  expect((await call("operations", { account }, "bad")).status).toBe(403);
  expect((await run(account, "suspend")).status).toBe(422);
  expect((await run(account, "suspend", { confirm: "API" })).status).toBe(422);
  expect(fake.writes).toHaveLength(0);
});

it("uses the chosen account's key, succeeds only once the provider confirms, and keeps the log", async () => {
  const fake = render();
  await connect("Other", "tok-other");
  const account = await connect();
  const first = await run(account, "suspend", { confirm: "api" });
  expect(fake.writes).toEqual([{ url: "https://api.render.com/v1/services/srv1/suspend", auth: "Bearer tok-main" }]);
  expect(first.data).toMatchObject({ state: "pending", account_label: "Main", service: "api" });
  expect((await recheck(first.data.id)).state).toBe("pending");
  fake.state.suspended = "suspended";
  expect((await recheck(first.data.id)).state).toBe("succeeded");
  // The next ordinary inventory read sees the new status.
  expect((await call(`accounts/${account}/inventory`)).data.resources[0].status).toBe("suspended");
  await worker.fetch(new Request(`https://api.example/api/v1/infrastructure/accounts/${account}`, { method: "DELETE", headers: { Origin: origin, "X-CSRF-Token": "csrf", Cookie: "__Host-os_session=u1" } }), env);
  expect((await call("operations")).data).toMatchObject([{ action: "suspend", state: "succeeded", account_label: "Main" }]);
  expect(db.prepare("SELECT action FROM audit_events WHERE resource_type='infra_operation' ORDER BY action").all().map((r: any) => r.action))
    .toEqual(["infrastructure.operation_started", "infrastructure.operation_succeeded"]);
});

it("follows a deploy to failure", async () => {
  const fake = render(() => Response.json({ id: "dep2" }, { status: 201 }));
  const account = await connect();
  const { data } = await run(account, "deploy");
  expect(data.state).toBe("pending");
  fake.state.deploy = "build_failed";
  expect(await recheck(data.id)).toMatchObject({ state: "failed", message: "Render reports: build failed." });
});

it("never sends the same request twice, nor two at once on one resource", async () => {
  const fake = render(() => Response.json({ id: "dep2" }, { status: 201 }));
  const account = await connect(), twin = await connect("Twin", "tok-twin");
  const body = { account, resource: "srv1", action: "deploy", key: "same-key-123" };
  const [a, b] = await Promise.all([call("operations", body), call("operations", body)]);
  expect([a.status, b.status].sort()).toEqual([200, 201]);
  expect((await run(twin, "deploy")).status).toBe(409);
  expect(fake.writes).toHaveLength(1);
});

it("reports rate limits as failures and frees the resource", async () => {
  const fake = render(() => new Response("", { status: 429, headers: { "retry-after": "30" } }));
  const account = await connect();
  expect((await run(account, "deploy")).data).toMatchObject({ state: "failed", message: "Rate limited by the provider. Try again in 30 seconds." });
  expect((await run(account, "deploy")).status).toBe(201);
  expect(fake.writes).toHaveLength(2);
});

it("does not claim an outcome after a timeout", async () => {
  const fake = render(() => { throw new Error("timeout"); });
  const account = await connect();
  expect((await run(account, "deploy")).data.state).toBe("unknown");
  const suspend = (await run(account, "suspend", { confirm: "api" })).data;
  expect(suspend.state).toBe("pending");
  fake.state.suspended = "suspended";
  expect((await recheck(suspend.id)).state).toBe("succeeded");
});

it("calls a restart accepted, not succeeded", async () => {
  render(() => new Response(null, { status: 200 }));
  expect((await run(await connect(), "restart")).data.state).toBe("accepted");
});

const resource = (more: object) => ({ id: "x", group: "service", name: "svc", project: "P", kind: "k", status: "live", detail: "", url: null, dashboardUrl: null, updatedAt: null, ...more }) as any;

it("offers no Start or Stop where Vercel and Cloudflare have none", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("cloudflare") ? Response.json({ success: true, result: { deployments: [] } })
    : url.includes("/deployments") ? Response.json({ deployments: [] }) : Response.json({ paused: false })));
  const vercel = await vercelOperator.capabilities({ resource: resource({ group: "project" }), values: {} }, client("t"));
  expect(vercel.actions.map((a) => a.id)).toEqual(["suspend"]);
  for (const group of ["worker", "d1", "zone"]) {
    const found = await cloudflareOperator.capabilities({ resource: resource({ group, id: `${group}:acc:name` }), values: {} }, client("t"));
    expect(found.actions).toEqual([]);
  }
});

it("does not call a Railway stop done until Railway says it stopped", async () => {
  let deploymentStopped = false;
  const deployment = () => ({ id: "d1", status: "SUCCESS", canRedeploy: true, canRollback: false, deploymentStopped });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: { deployment: deployment(), serviceInstance: { latestDeployment: deployment() }, deployments: { edges: [] } } })));
  const t = { resource: resource({ id: "s:e", projectId: "p", environment: "production" }), values: {} };
  const ids = async () => (await railwayOperator.capabilities(t, client("t"))).actions.map((a) => a.id);
  expect(await ids()).toEqual(["deploy", "redeploy", "restart", "stop", "env.create"]);
  expect((await railwayOperator.check(t, client("t"), "stop", { deploymentId: "d1" })).state).toBe("pending");
  deploymentStopped = true;
  expect((await railwayOperator.check(t, client("t"), "stop", { deploymentId: "d1" })).state).toBe("succeeded");
  expect(await ids()).toEqual(["deploy", "start", "env.create"]);
});

it("offers Vercel environments only within the plan's limit, and deletes the chosen one", async () => {
  let custom = { accountLimit: { total: 0 }, environments: [] as object[] };
  const writes: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    if (init.method === "DELETE") { writes.push(url); return Response.json({}); }
    if (url.includes("/custom-environments")) return Response.json(custom);
    return url.includes("/deployments") ? Response.json({ deployments: [] }) : Response.json({ paused: false });
  }));
  const t = { resource: resource({ id: "prj", group: "project" }), values: {} };
  const ids = async () => (await vercelOperator.capabilities(t, client("t"))).actions.map((a) => a.id);
  expect(await ids()).toEqual(["suspend"]);
  custom = { accountLimit: { total: 1 }, environments: [{ id: "env_1", slug: "staging" }] };
  expect(await ids()).toEqual(["suspend", "env.remove"]);
  expect((await vercelOperator.run(t, client("t"), "env.remove", { environmentId: "env_1" })).outcome?.state).toBe("succeeded");
  expect(writes).toEqual(["https://api.vercel.com/v9/projects/prj/custom-environments/env_1"]);
});

it("won't offer to delete an environment it can't name", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: { serviceInstance: { latestDeployment: null }, deployments: { edges: [] } } })));
  const found = await railwayOperator.capabilities({ resource: resource({ id: "s:env-id", projectId: "p", environment: "env-id" }), values: {} }, client("t"));
  expect(found.actions.map((a) => a.id)).not.toContain("env.delete");
});

it("treats an unreadable answer to a change as unknown, not as success or failure", async () => {
  render(() => new Response("<html>gateway</html>", { status: 200 }));
  expect((await run(await connect(), "deploy")).data.state).toBe("unknown");
});
