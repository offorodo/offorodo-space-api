import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker, { sha256 } from "../src/index";

const origin = "https://space.example", TOKEN = "rnd_supersecret_token_123";
let db: DatabaseSync, env: any, writes: string[];
afterEach(() => vi.unstubAllGlobals());
beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
  env = { SECRETS_KEY: "k".repeat(32), PASSWORD_PEPPER: "p".repeat(32), ALLOWED_ORIGINS: origin, DB: { prepare(sql: string) {
    let v: any[] = [];
    const s = { bind(...n: any[]) { v = n; return s; }, async all() { return { results: db.prepare(sql).all(...v) }; },
      async first() { return db.prepare(sql).get(...v) ?? null; }, async run() { return { meta: { changes: Number(db.prepare(sql).run(...v).changes) } }; } };
    return s;
  } } };
  for (const [user, role] of [["u1", "owner"], ["u2", "member"]]) {
    db.prepare("INSERT INTO users (id,email,username,role) VALUES (?,?,?,?)").run(user, `${user}@example.test`, user, role);
    db.prepare("INSERT INTO sessions (id,user_id,token_hash,csrf_hash,csrf_token,expires_at) VALUES (?,?,?,?,'csrf','2999-01-01T00:00:00Z')").run(`s-${user}`, user, await sha256(user), await sha256("csrf"));
  }
  writes = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    if (init.method && init.method !== "GET") { writes.push(url); return Response.json({ message: `bad key ${TOKEN}` }, { status: 400 }); }
    const service = { id: "srv1", name: "api", type: "web_service", suspended: "not_suspended", serviceDetails: {} };
    if (url.includes("/services?")) return Response.json([{ service }]);
    if (url.endsWith("/services/srv1")) return Response.json(service);
    return Response.json([]);
  }));
});

const seen: string[] = [];
async function call(path: string, { method = "GET", body, user = "u1", csrf = "csrf", from = origin }: { method?: string; body?: unknown; user?: string | null; csrf?: string; from?: string } = {}) {
  const res = await worker.fetch(new Request(`https://api.example/api/v1/${path}`, {
    method, body: body ? JSON.stringify(body) : undefined,
    headers: { Origin: from, "X-CSRF-Token": csrf, ...(user ? { Cookie: `__Host-os_session=${user}` } : {}) },
  }), env);
  const text = await res.text();
  seen.push(text);
  return { status: res.status, ...(text ? JSON.parse(text) : {}) };
}
async function connect() {
  const { data } = await call("infrastructure/accounts", { method: "POST", body: { provider: "render", label: "Main", values: { token: TOKEN } } });
  const account = data.accounts[0].id as string;
  await call(`infrastructure/accounts/${account}/inventory`);
  return account;
}
const suspend = (account: string, more = {}) => ({ method: "POST", body: { account, resource: "srv1", action: "suspend", key: "request-key-1", confirm: "api" }, ...more });

it("keeps every infrastructure route owner-only", async () => {
  const account = await connect();
  const paths = ["infrastructure", "infrastructure/accounts", "infrastructure/credentials", "infrastructure/audit", "infrastructure/operations",
    `infrastructure/accounts/${account}/inventory`, `infrastructure/accounts/${account}/actions?resource=srv1`];
  for (const path of paths) {
    expect((await call(path, { user: null })).status, path).toBe(401);
    expect((await call(path, { user: "u2" })).status, path).toBe(403);
  }
  expect((await call("infrastructure/operations", suspend(account, { user: "u2" }))).status).toBe(403);
  expect(writes).toHaveLength(0);
});

it("refuses cross-site, unconfirmed, stale and cross-account destructive requests, and logs them", async () => {
  const account = await connect();
  expect((await call("infrastructure/operations", suspend(account, { csrf: "no" }))).status).toBe(403);
  expect((await call("infrastructure/operations", suspend(account, { from: "https://evil.example" }))).status).toBe(403);
  expect((await call("infrastructure/operations", suspend("acc_someoneelse"))).status).toBe(404);
  db.prepare("INSERT INTO infra_accounts VALUES ('acc_other','u2','render','Theirs','x','y','2026-01-01','2026-01-01')").run();
  expect((await call("infrastructure/operations", suspend("acc_other"))).status).toBe(404);
  expect((await call("infrastructure/accounts/acc_other", { method: "DELETE" })).status).toBe(404);
  expect((await call("infrastructure/operations", suspend(account, { body: { account, resource: "srv1", action: "suspend", key: "request-key-2" } }))).status).toBe(422);
  db.exec("UPDATE sessions SET created_at='2026-01-01T00:00:00Z'");
  expect((await call("infrastructure/operations", suspend(account))).error.code).toBe("reauth_required");
  expect((await call(`infrastructure/accounts/${account}`, { method: "DELETE" })).error.code).toBe("reauth_required");
  expect(writes).toHaveLength(0);
  const { data } = await call("infrastructure/audit");
  expect(data.filter((e: any) => e.action === "infrastructure.request_denied").length).toBeGreaterThanOrEqual(6);
});

it("never returns, stores in clear or logs a provider key, even when the provider echoes it", async () => {
  seen.length = 0;
  const account = await connect();
  const { data } = await call("infrastructure/operations", suspend(account));
  expect(data.message).toContain("[redacted]");
  await call("infrastructure/accounts"); await call("infrastructure/audit"); await call("infrastructure/operations");
  expect(seen.join()).not.toContain(TOKEN);
  for (const t of ["infra_accounts", "infra_snapshots", "infra_operations", "audit_events"]) expect(JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all())).not.toContain(TOKEN);
  const logged = (await call("infrastructure/audit")).data.find((e: any) => e.action === "infrastructure.operation_failed");
  expect(logged.metadata).toMatchObject({ provider: "render", account: "Main", service: "api", operation: "suspend", result: "failed" });
});

it("rotates the encryption key", async () => {
  const account = await connect();
  env.SECRETS_KEY_PREVIOUS = env.SECRETS_KEY; env.SECRETS_KEY = "n".repeat(32);
  expect((await call("infrastructure/rotate-key", { method: "POST" })).data).toEqual({ resealed: 1, unreadable: 0 });
  delete env.SECRETS_KEY_PREVIOUS;
  await call(`infrastructure/accounts/${account}/inventory`);
  expect((await call(`infrastructure/accounts/${account}/actions?resource=srv1`)).status).toBe(200);
});

it("rate limits changes and password guessing", async () => {
  const codes: number[] = [];
  for (let i = 0; i < 32; i++) codes.push((await call("infrastructure/operations", { method: "POST", body: {} })).status);
  expect(codes.at(-1)).toBe(429);
  const logins = await Promise.all(Array.from({ length: 40 }, (_, i) => call("auth/login", { method: "POST", user: null, body: { username: `x${i}`, password: "wrong" } })));
  expect(logins.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(10);
});

it("hides internal errors", async () => {
  env.DB = { prepare() { throw new Error("secret sql detail"); } };
  const r = await call("projects");
  expect(r.status).toBe(500);
  expect(JSON.stringify(r)).not.toContain("secret sql");
});
