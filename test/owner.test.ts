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

const project = (title: string, visibility: string) => call("POST", "/api/v1/projects", { title, url: "https://example.test/", visibility });

describe("privacy", () => {
  it("keeps Papyra and TeleFLAC as private records", async () => {
    const mine = (await call("GET", "/api/v1/projects")).data;
    expect(mine.map((p: any) => [p.title, p.visibility]).sort()).toEqual([["Papyra", "private"], ["TeleFLAC", "private"]]);
    expect((await call("GET", "/api/v1/public/projects", undefined, false)).data).toEqual([]);
  });

  it("strips private ids from the public homepage", async () => {
    const shown = (await project("Shown", "public")).data.id;
    const hidden = (await project("Hidden", "private")).data.id;
    await call("PATCH", "/api/v1/homepage", { title: "t", description: "d", show_projects: true, selected_project_ids: [hidden, shown, "prj_teleflac"] });
    const config = (await call("GET", "/api/v1/public/homepage", undefined, false)).data;
    expect(config.selected_project_ids).toEqual([shown]);
  });

  it("does not send the text of switched-off homepage blocks", async () => {
    await call("PATCH", "/api/v1/homepage", { title: "t", description: "d", hidden_blocks: ["contact"], extras: { now: "Reading", email: "me@example.test", contact: "Write" } });
    const { extras } = (await call("GET", "/api/v1/public/homepage", undefined, false)).data;
    expect(extras.now).toBe("Reading");
    expect(extras).not.toHaveProperty("email");
    expect(extras).not.toHaveProperty("contact");
    expect((await call("GET", "/api/v1/homepage")).data.extras.email).toBe("me@example.test");
  });

  it("keeps drafts and hidden sections away from visitors", async () => {
    const sections = [{ id: "a", heading: "Shown", body: "x" }, { id: "b", heading: "Hidden", body: "y", hidden: true }];
    await call("PATCH", "/api/v1/homepage", { title: "live", description: "d", sections, publish: true });
    await call("PATCH", "/api/v1/homepage", { title: "draft", description: "d", sections, draft: true });
    const seen = (await call("GET", "/api/v1/public/homepage", undefined, false)).data;
    expect(seen.title).toBe("live");
    expect(seen.draft).toBeUndefined();
    expect(seen.sections.map((s: any) => s.heading)).toEqual(["Shown"]);
    expect((await call("GET", "/api/v1/homepage")).data.draft.title).toBe("draft");
  });

  it("requires a session for every owner route", async () => {
    for (const path of ["/api/v1/overview", "/api/v1/search?q=a", "/api/v1/trash", "/api/v1/activity", "/api/v1/auth/sessions"]) {
      expect((await call("GET", path, undefined, false)).status).toBe(401);
    }
    expect((await call("POST", "/api/v1/trash/project/x/restore", undefined, false)).status).toBe(401);
  });
});

describe("owner tools", () => {
  it("searches, counts and restores deleted items", async () => {
    const item = (await project("Findable thing", "private")).data.id;
    expect((await call("GET", "/api/v1/search?q=findable")).data).toMatchObject([{ type: "project", id: item }]);
    expect((await call("DELETE", `/api/v1/projects/${item}`)).status).toBe(204);
    expect((await call("GET", "/api/v1/trash")).data).toMatchObject([{ type: "project", id: item }]);
    expect((await call("POST", `/api/v1/trash/project/${item}/restore`)).status).toBe(204);
    expect((await call("GET", "/api/v1/overview")).data.counts.projects).toBe(3);
    expect((await call("GET", "/api/v1/activity")).data.map((a: any) => a.action)).toContain("item.restored");
  });

  it("restores a note to its original path", async () => {
    const vault = (await call("POST", "/api/v1/vaults", { name: "v" })).data.id;
    const note = (await call("POST", `/api/v1/vaults/${vault}/notes`, { path: "/a.md", content: "secret words" })).data.id;
    await call("DELETE", `/api/v1/notes/${note}`);
    expect((await call("POST", `/api/v1/trash/note/${note}/restore`)).status).toBe(204);
    expect((await call("GET", `/api/v1/notes/${note}`)).data.path).toBe("/a.md");
    expect((await call("GET", "/api/v1/search?q=secret")).data).toHaveLength(1);
  });

  it("renames a note and refuses a taken or nested path", async () => {
    const vault = (await call("POST", "/api/v1/vaults", { name: "v" })).data.id;
    const add = async (path: string) => (await call("POST", `/api/v1/vaults/${vault}/notes`, { path, content: "x" })).data.id;
    const note = await add("/a.md");
    await add("/b.md");
    const patch = (path: string) => call("PATCH", `/api/v1/notes/${note}`, { content: "x", path });
    expect((await patch("/c.md")).data.path).toBe("/c.md");
    expect((await patch("/b.md")).status).toBe(409);
    expect((await patch("/d/e.md")).status).toBe(422);
    expect((await call("GET", `/api/v1/notes/${note}`)).data.path).toBe("/c.md");
  });

  it("changes the password and signs out other sessions", async () => {
    const first = { cookie, csrf };
    await login(PASSWORD);
    expect((await call("POST", "/api/v1/auth/password", { current_password: "wrong", new_password: "a much longer password" })).status).toBe(403);
    expect((await call("POST", "/api/v1/auth/password", { current_password: PASSWORD, new_password: "short" })).status).toBe(422);
    expect((await call("POST", "/api/v1/auth/password", { current_password: PASSWORD, new_password: "a much longer password" })).status).toBe(204);
    expect((await call("GET", "/api/v1/auth/sessions")).data).toHaveLength(1);
    ({ cookie, csrf } = first);
    expect((await call("GET", "/api/v1/auth/sessions")).status).toBe(401);
    expect(await login(PASSWORD)).toBe(401);
    expect(await login("a much longer password")).toBe(200);
  });
});

describe("emptying the trash", () => {
  it("deletes only trashed items, their collection links and note history", async () => {
    const gone = (await project("Gone", "private")).data.id;
    const kept = (await project("Kept", "private")).data.id;
    const col = (await call("POST", "/api/v1/collections", { title: "Mix" })).data.id;
    for (const item_id of [gone, kept]) expect((await call("POST", `/api/v1/collections/${col}/items`, { item_type: "project", item_id })).status).toBe(201);
    expect((await call("DELETE", `/api/v1/projects/${gone}`)).status).toBe(204);
    const result = await call("DELETE", "/api/v1/trash");
    expect(result.status).toBe(200);
    expect(result.data.count).toBe(1);
    expect(result.data.bytes).toBeGreaterThan(0);
    expect((await call("GET", "/api/v1/trash")).data).toEqual([]);
    expect(db.prepare("SELECT item_id FROM collection_items").all().map((r: any) => r.item_id)).toEqual([kept]);
    expect(db.prepare("SELECT id FROM projects WHERE id IN (?,?)").all(gone, kept).map((r: any) => r.id)).toEqual([kept]);
  });

  it("requires a signed-in request with a CSRF token", async () => {
    expect((await call("DELETE", "/api/v1/trash", undefined, false)).status).toBe(401);
    csrf = "wrong";
    expect((await call("DELETE", "/api/v1/trash")).status).toBe(403);
  });
});
