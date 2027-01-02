import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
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

describe("note colour and lock", () => {
  it("are saved for every device, without counting as an edit", async () => {
    expect(await login(PASSWORD)).toBe(200);
    const vault = (await call("POST", "/api/v1/vaults", { name: "Personal" })).data;
    const note = (await call("POST", `/api/v1/vaults/${vault.id}/notes`, { path: "/a.md", content: "x" })).data;
    const read = async () => (await call("GET", `/api/v1/vaults/${vault.id}/notes?include=content`)).data[0];
    expect(await read()).toMatchObject({ color: null, lock_hash: null });

    const lock = { salt: "s-1", hash: "a".repeat(64) };
    expect((await call("PATCH", `/api/v1/notes/${note.id}/meta`, { color: "sage", lock })).status).toBe(204);
    expect(await read()).toMatchObject({ color: "sage", lock_salt: "s-1", lock_hash: lock.hash, updated_at: note.updated_at });

    expect((await call("PATCH", `/api/v1/notes/${note.id}/meta`, { lock: null })).status).toBe(204);
    expect(await read()).toMatchObject({ color: "sage", lock_salt: "", lock_hash: "" });
  });

  it("reject bad values, unknown notes and signed-out callers", async () => {
    await login(PASSWORD);
    expect((await call("PATCH", "/api/v1/notes/fil_none/meta", { color: "Red;" })).status).toBe(422);
    expect((await call("PATCH", "/api/v1/notes/fil_none/meta", {})).status).toBe(422);
    expect((await call("PATCH", "/api/v1/notes/fil_none/meta", { color: "sage" })).status).toBe(404);
    expect((await call("PATCH", "/api/v1/notes/fil_none/meta", { color: "sage" }, false)).status).toBe(401);
  });

  it("saves a folder and a position, and refuses bad ones", async () => {
    const vault = (await call("POST", "/api/v1/vaults", { name: "Personal" })).data;
    const note = (await call("POST", `/api/v1/vaults/${vault.id}/notes`, { path: "/a.md", content: "x" })).data;
    const read = async () => (await call("GET", `/api/v1/vaults/${vault.id}/notes`)).data[0];
    expect(await read()).toMatchObject({ folder: null, sort: null });
    expect((await call("PATCH", `/api/v1/notes/${note.id}/meta`, { folder: "Work", sort: 1024 })).status).toBe(204);
    expect(await read()).toMatchObject({ folder: "Work", sort: 1024, updated_at: note.updated_at });
    expect((await call("GET", `/api/v1/notes/${note.id}`)).data).toMatchObject({ folder: "Work", sort: 1024 });
    for (const bad of [{ folder: "x".repeat(41) }, { sort: -1 }, { sort: 1.5 }, { folder: 3 }])
      expect((await call("PATCH", `/api/v1/notes/${note.id}/meta`, bad)).status).toBe(422);
  });

  it("still lists notes before the folder migration is applied", async () => {
    const vault = (await call("POST", "/api/v1/vaults", { name: "Personal" })).data;
    const note = (await call("POST", `/api/v1/vaults/${vault.id}/notes`, { path: "/a.md", content: "x" })).data;
    db.exec("ALTER TABLE files DROP COLUMN note_folder; ALTER TABLE files DROP COLUMN note_sort;");
    expect((await call("GET", `/api/v1/vaults/${vault.id}/notes`)).data).toHaveLength(1);
    expect((await call("GET", `/api/v1/notes/${note.id}`)).status).toBe(200);
  });
});
