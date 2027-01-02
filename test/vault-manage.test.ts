import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { passwordHash, toB64 } from "../src/index";
import { SECTIONS, guestArea } from "../src/guest";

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

describe("vault rename and delete", () => {
  it("renames, refuses taken names, and deletes only an emptied vault", async () => {
    const one = (await call("POST", "/api/v1/vaults", { name: "One" })).data.id;
    const two = (await call("POST", "/api/v1/vaults", { name: "Two" })).data.id;
    expect((await call("PATCH", `/api/v1/vaults/${two}`, { name: "One" })).status).toBe(409);
    expect((await call("PATCH", `/api/v1/vaults/${two}`, { name: "Work" })).status).toBe(204);
    const note = (await call("POST", `/api/v1/vaults/${two}/notes`, { path: "/a.md", content: "x" })).data.id;
    expect((await call("DELETE", `/api/v1/vaults/${two}`)).status).toBe(409);
    await call("DELETE", `/api/v1/notes/${note}`);
    expect((await call("DELETE", `/api/v1/vaults/${two}`)).status).toBe(204);
    expect((db.prepare("SELECT vault_id FROM files WHERE id=?").get(note) as any).vault_id).toBe(one);
    expect((await call("DELETE", `/api/v1/vaults/${one}`)).status).toBe(409);
    expect((await call("POST", "/api/v1/vaults", { name: "Work" })).status).toBe(201);
  });
});

describe("bookmark vaults", () => {
  it("are separate from note vaults and move their bookmarks on delete", async () => {
    await call("POST", "/api/v1/vaults", { name: "Notes only" });
    const first = (await call("GET", "/api/v1/bookmark-vaults")).data[0].id;
    const second = (await call("POST", "/api/v1/bookmark-vaults", { name: "Work" })).data.id;
    const mark = (await call("POST", "/api/v1/bookmarks", { title: "a", url: "https://a.test", vault_id: second })).data.id;
    expect((await call("PATCH", `/api/v1/bookmark-vaults/${second}`, { name: "Office" })).status).toBe(204);
    expect((await call("DELETE", `/api/v1/bookmark-vaults/${second}`)).status).toBe(204);
    expect((db.prepare("SELECT vault_id FROM bookmarks WHERE id=?").get(mark) as any).vault_id).toBe(first);
    expect((await call("DELETE", `/api/v1/bookmark-vaults/${first}`)).status).toBe(409);
    expect((await call("GET", "/api/v1/vaults")).data).toHaveLength(1);
  });
});
