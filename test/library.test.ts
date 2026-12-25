import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import worker, { passwordHash, toB64 } from "../src/index";

const ORIGIN = "https://app.example.test";
const PEPPER = "p".repeat(40);
const PASSWORD = "correct horse battery";
const dir = new URL("../migrations/", import.meta.url);
const migrations = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();

/** Just enough of D1 over node:sqlite to run the real SQL. */
function d1(db: DatabaseSync) {
  return { async batch(statements: { run(): Promise<unknown> }[]) {
    db.exec("BEGIN");
    try { const out = []; for (const s of statements) out.push(await s.run()); db.exec("COMMIT"); return out; }
    catch (e) { db.exec("ROLLBACK"); throw e; }
  }, prepare(sql: string) {
    let values: any[] = [];
    const statement = {
      bind(...next: any[]) { values = next; return statement; },
      async first() { return db.prepare(sql).get(...values) ?? null; },
      async all() { return { results: db.prepare(sql).all(...values) }; },
      async run() { return { meta: { changes: Number(db.prepare(sql).run(...values).changes) } }; },
    };
    return statement;
  } };
}

let db: DatabaseSync;
let env: any;
let cookie = "";
let csrf = "";

async function call(method: string, path: string, body?: unknown, signedIn = true) {
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (signedIn) Object.assign(headers, { Cookie: cookie, "X-CSRF-Token": csrf });
  const response = await worker.fetch(new Request(`https://api.example.test${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }), env);
  const data = response.status === 204 ? null : ((await response.json()) as any).data;
  return { status: response.status, data, response };
}

async function login(password: string) {
  const result = await call("POST", "/api/v1/auth/login", { username: "owner", password }, false);
  if (result.status === 200) {
    cookie = result.response.headers.get("set-cookie")!.split(";")[0];
    csrf = result.data.csrf_token;
  }
  return result.status;
}

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  const salt = new Uint8Array(16).fill(1);
  for (const file of migrations) {
    if (file.startsWith("0008")) {
      db.prepare("INSERT INTO users (id,email,username,password_hash,role) VALUES ('u1','o@example.test','owner',?,'owner')")
        .run(`pbkdf2_sha256$100000$${toB64(salt)}$${await passwordHash(PASSWORD, salt, PEPPER)}`);
    }
    db.exec(readFileSync(new URL(file, dir), "utf8"));
  }
  env = { DB: d1(db), ALLOWED_ORIGINS: ORIGIN, PASSWORD_PEPPER: PEPPER };
  expect(await login(PASSWORD)).toBe(200);
});

describe("library", () => {
  it("is private until published, and trash unpublishes", async () => {
    const file = { pathname: "library/a/x.png", name: "x.png", mime: "image/png", size: 3 };
    expect((await call("POST", "/api/v1/library", file, false)).status).toBe(401);
    const { id } = (await call("POST", "/api/v1/library", file)).data;
    const open = async () => (await call("GET", `/api/v1/public/library/${id}`, undefined, false)).status;
    expect((await call("GET", "/api/v1/library", undefined, false)).status).toBe(401);
    expect(await open()).toBe(404);
    await call("PATCH", `/api/v1/library/${id}`, { published: true });
    expect(await open()).toBe(200);
    await call("PATCH", `/api/v1/library/${id}`, { published: false });
    expect(await open()).toBe(404);
    await call("PATCH", `/api/v1/library/${id}`, { published: true });
    expect((await call("DELETE", `/api/v1/library/${id}`)).data.purge).toBeNull();
    await call("PATCH", `/api/v1/library/${id}`, { restore: true });
    expect(await open()).toBe(404);
    await call("DELETE", `/api/v1/library/${id}`);
    expect((await call("DELETE", `/api/v1/library/${id}`)).data.purge).toBe(file.pathname);
  });

  it("keeps a scheduled file private until its date", async () => {
    const { id } = (await call("POST", "/api/v1/library", { pathname: "library/b/y.png", name: "y.png", mime: "image/png", size: 3 })).data;
    const open = async () => (await call("GET", `/api/v1/public/library/${id}`, undefined, false)).status;
    await call("PATCH", `/api/v1/library/${id}`, { published: true, section: "files", show_from: "2999-01-01T00:00:00Z" });
    expect(await open()).toBe(404);
    expect((await call("GET", "/api/v1/public/library", undefined, false)).data).toEqual([]);
    expect((await call("PATCH", `/api/v1/library/${id}`, { show_from: "soon" })).status).toBe(400);
    await call("PATCH", `/api/v1/library/${id}`, { show_from: null, section: "nonsense" });
    expect(await open()).toBe(200);
    expect((await call("GET", "/api/v1/library")).data[0].section).toBe("files");
  });
});
