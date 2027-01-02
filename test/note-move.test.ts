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

describe("moving a note to another vault", () => {
  const setup = async () => {
    const from = (await call("POST", "/api/v1/vaults", { name: "Personal" })).data;
    const to = (await call("POST", "/api/v1/vaults", { name: "Work" })).data;
    const note = (await call("POST", `/api/v1/vaults/${from.id}/notes`, { path: "/a.md", content: "x" })).data;
    const list = async (vault: string) => (await call("GET", `/api/v1/vaults/${vault}/notes`)).data;
    const move = (vault_id: unknown, signedIn = true) => call("PATCH", `/api/v1/notes/${note.id}/vault`, { vault_id }, signedIn);
    return { from, to, note, list, move };
  };

  it("keeps the id, colour, lock, highlights and date, and clears the folder", async () => {
    const { from, to, note, list, move } = await setup();
    await call("PATCH", `/api/v1/notes/${note.id}/meta`, { color: "sage", lock: { salt: "s", hash: "a".repeat(64) }, folder: "Old", sort: 5 });
    db.prepare("INSERT INTO reader_marks (id,user_id,note_id,kind,start,quote,created_at) VALUES ('m1','u1',?,'highlight',0,'x','now')").run(note.id);
    expect((await move(to.id)).status).toBe(204);
    expect(await list(from.id)).toHaveLength(0);
    expect((await list(to.id))[0]).toMatchObject({ id: note.id, color: "sage", lock_salt: "s", folder: "", sort: 0, updated_at: note.updated_at });
    expect(db.prepare("SELECT COUNT(*) AS n FROM reader_marks WHERE note_id=?").get(note.id)).toMatchObject({ n: 1 });
    expect((await move(to.id)).status).toBe(204); // A retry after a lost reply.
  });

  it("refuses a title the target already has, ignoring case", async () => {
    const { from, to, list, move } = await setup();
    await call("POST", `/api/v1/vaults/${to.id}/notes`, { path: "/A.md", content: "y" });
    expect((await move(to.id)).status).toBe(409);
    expect(await list(from.id)).toHaveLength(1);
  });

  it("needs a session, a CSRF token and ownership of both", async () => {
    const { from, to, list, move } = await setup();
    db.prepare("INSERT INTO users (id,email,role) VALUES ('u2','x@example.test','member')").run();
    db.prepare("INSERT INTO vaults (id,user_id,name) VALUES ('other','u2','Theirs')").run();
    expect((await move("other")).status).toBe(404);
    expect((await move(undefined)).status).toBe(422);
    expect((await move(to.id, false)).status).toBe(401);
    const good = csrf;
    csrf = "wrong";
    expect((await move(to.id)).status).toBe(403);
    csrf = good;
    db.prepare("UPDATE vaults SET user_id='u2' WHERE id=?").run(from.id);
    expect((await move(to.id)).status).toBe(404);
    db.prepare("UPDATE vaults SET user_id='u1' WHERE id=?").run(from.id);
    expect(await list(from.id)).toHaveLength(1);
  });

  it("is closed to guests", () => {
    expect(guestArea("PATCH", "/api/v1/notes/fil_1/vault", SECTIONS)).toBeNull();
  });

  it("works before the folder migration is applied", async () => {
    const { to, list, move } = await setup();
    db.exec("ALTER TABLE files DROP COLUMN note_folder; ALTER TABLE files DROP COLUMN note_sort;");
    expect((await move(to.id)).status).toBe(204);
    expect(await list(to.id)).toHaveLength(1);
  });
});
