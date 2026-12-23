import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker, { sha256 } from "../src/index";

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
  for (const [user, role] of [["u1", "owner"], ["u2", "member"]]) {
    db.prepare("INSERT INTO users (id,email,username,role) VALUES (?,?,?,?)").run(user, `${user}@example.test`, user, role);
    db.prepare("INSERT INTO sessions (id,user_id,token_hash,csrf_hash,csrf_token,expires_at) VALUES (?,?,?,?,?,?)")
      .run(`s_${user}`, user, await sha256(user), await sha256("csrf"), "csrf", "2999-01-01T00:00:00Z");
  }
});

async function call(path: string, { method = "GET", body, user = "u1", csrf = "csrf" }: { method?: string; body?: unknown; user?: string | null; csrf?: string } = {}) {
  const res = await worker.fetch(new Request(`https://api.example/api/v1/infrastructure/accounts${path}`, {
    method, body: body ? JSON.stringify(body) : undefined,
    headers: { Origin: origin, "X-CSRF-Token": csrf, ...(user ? { Cookie: `__Host-os_session=${user}` } : {}) },
  }), env);
  return { status: res.status, ...(await res.json() as any) };
}
const add = (provider: string, label: string, values: Record<string, string>) => call("", { method: "POST", body: { provider, label, values } });

it("requires the owner and a CSRF token", async () => {
  expect((await call("", { user: null })).status).toBe(401);
  expect((await call("", { user: "u2" })).status).toBe(403);
  expect((await call("", { method: "POST", csrf: "bad", body: {} })).status).toBe(403);
});

it("starts disconnected, with no accounts and four providers", async () => {
  const { data } = await call("");
  expect(data.accounts).toEqual([]);
  expect(data.providers.map((p: any) => p.id)).toEqual(["render", "railway", "vercel", "cloudflare", "deplexo"]);
});

it("keeps several accounts per provider and never returns a key", async () => {
  expect((await add("render", "Personal", { token: "secret-one" })).status).toBe(201);
  const { data } = await add("render", "Work", { token: "secret-two" });
  expect(data.accounts.map((a: any) => a.label)).toEqual(["Personal", "Work"]);
  expect(JSON.stringify(data) + JSON.stringify(db.prepare("SELECT * FROM infra_accounts").all())).not.toMatch(/secret-(one|two)/);
  expect((await add("render", "Work", { token: "x" })).status).toBe(409);
  expect((await add("heroku", "Other", { token: "x" })).status).toBe(422);
  expect((await add("cloudflare", "No token", { accountId: "a" })).status).toBe(422);
  const renamed = await call(`/${data.accounts[1].id}`, { method: "PATCH", body: { label: "Client" } });
  expect(renamed.data.accounts.map((a: any) => a.label)).toEqual(["Client", "Personal"]);
  expect((await call(`/${data.accounts[0].id}`, { method: "DELETE" })).data.accounts).toHaveLength(1);
});

it("shows a Usage key as an account until the same key is added", async () => {
  env.RENDER_API_KEY = "shared-key";
  expect((await call("")).data.accounts).toMatchObject([{ id: "usage_render", source: "usage" }]);
  expect((await add("render", "Main", { token: "shared-key" })).data.accounts).toMatchObject([{ label: "Main" }]);
});

it("reads inventory, then reports unavailable when the provider rejects the key", async () => {
  const { data } = await add("render", "Main", { token: "t" });
  const account = data.accounts[0].id;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/deploys") ? Response.json([{ deploy: { status: "build_failed" } }])
    : url.includes("/projects") ? Response.json([{ project: { name: "Shop", environmentIds: ["evm1"] } }])
    : !url.includes("/services?") ? Response.json([])
    : Response.json([{ service: { id: "srv1", name: "api", type: "web_service", environmentId: "evm1", dashboardUrl: "javascript:alert(1)", serviceDetails: { url: "https://api.example" } } }])));
  const first = await call(`/${account}/inventory`);
  expect(first.data).toMatchObject({ state: "connected", resources: [{ project: "Shop", name: "api", status: "failed", url: "https://api.example", dashboardUrl: null }] });
  await call(`/${account}`, { method: "PATCH", body: { label: "Main", values: { token: "revoked" } } });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));
  expect((await call(`/${account}/inventory`)).data).toMatchObject({ state: "unavailable", resources: [], fetched_at: null });
  expect((await call("/acc_missing/inventory")).status).toBe(404);
});

const renderOk = async (url: string) => url.includes("/metrics/") ? Response.json([{ values: [{ timestamp: "2026-01-01T00:00:00Z", value: 1 }] }])
  : url.includes("/services?") ? Response.json([{ service: { id: "srv1", name: "api", type: "web_service", serviceDetails: {} } }]) : Response.json([]);

it("persists the inventory, keeps it when the provider fails, and drops it with the account", async () => {
  const account = (await add("render", "Main", { token: "t" })).data.accounts[0].id;
  vi.stubGlobal("fetch", vi.fn(renderOk));
  await call(`/${account}/inventory`);
  expect(db.prepare("SELECT * FROM infra_snapshots").all()).toHaveLength(1);
  const offline = vi.fn(async () => new Response("", { status: 500 }));
  vi.stubGlobal("fetch", offline);
  expect((await call(`/${account}/inventory`)).data.resources).toHaveLength(1);
  expect(offline).not.toHaveBeenCalled();
  db.exec("UPDATE infra_snapshots SET attempted_at='2000-01-01T00:00:00Z'");
  const later = await call(`/${account}/inventory`);
  expect(later.data).toMatchObject({ state: "unavailable", message: "The provider returned 500.", resources: [{ name: "api", sync: "stale" }] });
  expect(later.data.fetched_at).toBeTruthy();
  await call(`/${account}`, { method: "DELETE" });
  expect(db.prepare("SELECT * FROM infra_snapshots").all()).toHaveLength(0);
});

it("serves CPU and memory only for the owner's known resources", async () => {
  const account = (await add("render", "Main", { token: "t" })).data.accounts[0].id;
  vi.stubGlobal("fetch", vi.fn(renderOk));
  await call(`/${account}/inventory`);
  expect((await call(`/${account}/metrics?resource=srv1`)).data).toMatchObject({ cpu: 1, memory: 1 });
  expect((await call(`/${account}/metrics?resource=other`)).status).toBe(404);
  expect((await call(`/${account}/metrics?resource=srv1`, { user: "u2" })).status).toBe(403);
});

it("syncs the stalest account from the cron, and never stores a key in the snapshot", async () => {
  env.RENDER_API_KEY = "plain-usage-key";
  vi.stubGlobal("fetch", vi.fn(renderOk));
  await worker.scheduled({}, env);
  const rows = db.prepare("SELECT * FROM infra_snapshots").all();
  expect(rows).toMatchObject([{ account_id: "usage_render", state: "connected" }]);
  expect(JSON.stringify(rows)).not.toContain("plain-usage-key");
  vi.mocked(fetch).mockClear();
  await worker.scheduled({}, env);
  expect(fetch).not.toHaveBeenCalled();
});

it("does not let an unreadable key hold up the cron queue", async () => {
  await add("render", "Broken", { token: "a" });
  await add("render", "Working", { token: "b" });
  db.exec("UPDATE infra_accounts SET ciphertext='AAAA' WHERE label='Broken'");
  vi.stubGlobal("fetch", vi.fn(renderOk));
  await worker.scheduled({}, env);
  await worker.scheduled({}, env);
  expect(db.prepare("SELECT state FROM infra_snapshots ORDER BY state").all()).toEqual([{ state: "connected" }, { state: "unavailable" }]);
});
