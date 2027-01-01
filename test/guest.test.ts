import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { passwordHash, toB64 } from "../src/index";
import { GUEST_ALLOWED, SECTIONS } from "../src/guest";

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

afterEach(() => vi.useRealTimers());

type Who = { cookie: string; csrf: string };
let owner: Who;
const as = (who: Who) => { cookie = who.cookie; csrf = who.csrf; };
beforeEach(() => { owner = { cookie, csrf }; });

const makePass = async (sections: string[], extra: Record<string, unknown> = {}) => {
  as(owner);
  return call("POST", "/api/v1/auth/guest-passes", { label: "A friend", sections, duration_minutes: 60, current_password: PASSWORD, ...extra });
};
const guestLogin = async (password: string) => {
  const result = await call("POST", "/api/v1/auth/guest", { password }, false);
  if (result.status === 200) as({ cookie: result.response.headers.get("set-cookie")!.split(";")[0], csrf: result.data.csrf_token });
  return result;
};
/** Makes a pass, signs in with it, and leaves the guest as the caller. */
const asGuest = async (sections: string[] = [...SECTIONS]) => {
  const made = (await makePass(sections)).data;
  expect((await guestLogin(made.password)).status).toBe(200);
  return made as { id: string; password: string };
};
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const file = { pathname: "library/a/file-x.png", name: "x.png", mime: "image/png", size: 3 };

describe("creating temporary passwords", () => {
  it("needs the current password and stores only a hash", async () => {
    expect((await makePass(["notes"], { current_password: "wrong" })).status).toBe(403);
    const made = await makePass(["notes"]);
    expect(made.status).toBe(201);
    expect(made.data.password).toMatch(/^([A-Z2-9]{4}-){3}[A-Z2-9]{4}$/);
    expect(JSON.stringify(db.prepare("SELECT * FROM guest_passes").all())).not.toContain(made.data.password);
    const listed = (await call("GET", "/api/v1/auth/guest-passes")).data;
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain("password");
  });

  it("accepts a custom password without echoing it, and checks the limits", async () => {
    const made = await makePass(["notes"], { password: "purple kettle harbour" });
    expect(made.status).toBe(201);
    expect(made.data.password).toBeUndefined();
    expect((await guestLogin("purple kettle harbour")).status).toBe(200);
    expect((await makePass(["notes"], { password: "purple kettle harbour" })).status).toBe(409);
    for (const bad of [{ password: "short" }, { password: PASSWORD }, { duration_minutes: 59 }, { duration_minutes: 43_201 }, { sections: ["settings"] }, { label: " " }]) {
      expect((await makePass(["notes"], bad)).status).toBe(422);
    }
  });
});

describe("what a guest can do", () => {
  it("views and adds in allowed sections only, and everything added stays private", async () => {
    await asGuest(["bookmarks", "projects"]);
    const bookmark = await call("POST", "/api/v1/bookmarks", { title: "A", url: "https://example.test", visibility: "public" });
    const project = await call("POST", "/api/v1/projects", { title: "B", url: "https://example.test", visibility: "unlisted" });
    expect([bookmark.status, project.status]).toEqual([201, 201]);
    expect([bookmark.data.visibility, project.data.visibility]).toEqual(["private", "private"]);
    expect((await call("GET", "/api/v1/bookmarks")).data).toHaveLength(1);
    for (const path of ["/api/v1/vaults", "/api/v1/collections", "/api/v1/reading/library", "/api/v1/library"]) {
      expect((await call("GET", path)).status, path).toBe(403);
    }
    expect((await call("GET", "/api/v1/public/homepage")).status).toBe(200);
  });

  it("is refused every edit, delete, publish and owner route, even with all sections", async () => {
    const bookmark = (await call("POST", "/api/v1/bookmarks", { title: "Mine", url: "https://example.test" })).data.id;
    const vault = (await call("POST", "/api/v1/vaults", { name: "Notes" })).data.id;
    const note = (await call("POST", `/api/v1/vaults/${vault}/notes`, { path: "/a.md", content: "text" })).data.id;
    const collection = (await call("POST", "/api/v1/collections", { title: "C" })).data.id;
    const { id: passId } = await asGuest();
    const blocked = [
      ["PATCH", `/api/v1/bookmarks/${bookmark}`], ["DELETE", `/api/v1/bookmarks/${bookmark}`],
      ["PATCH", "/api/v1/projects/prj_x"], ["DELETE", "/api/v1/projects/prj_x"],
      ["PATCH", `/api/v1/notes/${note}`], ["DELETE", `/api/v1/notes/${note}`], ["POST", `/api/v1/notes/${note}/marks`],
      ["PATCH", "/api/v1/marks/mrk_x"], ["DELETE", "/api/v1/marks/mrk_x"],
      ["PATCH", `/api/v1/collections/${collection}`], ["DELETE", `/api/v1/collections/${collection}`],
      ["DELETE", `/api/v1/collections/${collection}/items/note/${note}`],
      ["PATCH", "/api/v1/library/x"], ["DELETE", "/api/v1/library/x"],
      ["PATCH", "/api/v1/reading/bookmarks/x"], ["DELETE", "/api/v1/reading/bookmarks/x"],
      ["POST", "/api/v1/reading/bookmarks/x/content"], ["DELETE", "/api/v1/reading/bookmarks/x/content"],
      ["POST", "/api/v1/reading/bookmarks/x/extract"], ["PATCH", "/api/v1/reading/bookmarks/x/progress"],
      ["GET", "/api/v1/reading/stats"], ["GET", "/api/v1/reading/history"], ["GET", "/api/v1/reading/usage"],
      ["POST", "/api/v1/auth/password"], ["POST", "/api/v1/auth/recovery-codes"], ["GET", "/api/v1/auth/recovery-codes"],
      ["POST", "/api/v1/auth/reset"], ["POST", "/api/v1/auth/recover"], ["POST", "/api/v1/auth/forgot"],
      ["GET", "/api/v1/auth/sessions"], ["DELETE", "/api/v1/auth/sessions/x"],
      ["GET", "/api/v1/auth/guest-passes"], ["POST", "/api/v1/auth/guest-passes"], ["DELETE", `/api/v1/auth/guest-passes/${passId}`],
      ["GET", "/api/v1/trash"], ["DELETE", "/api/v1/trash"], ["POST", `/api/v1/trash/note/${note}/restore`],
      ["GET", "/api/v1/search?q=a"], ["GET", "/api/v1/activity"], ["GET", "/api/v1/overview"],
      ["GET", "/api/v1/infrastructure"], ["GET", "/api/v1/infrastructure/accounts"], ["POST", "/api/v1/infrastructure/credentials"],
      ["GET", "/api/v1/homepage"], ["PATCH", "/api/v1/homepage"], ["GET", "/api/v1/theme"], ["PATCH", "/api/v1/theme"],
      ["GET", "/api/v1/something-new"], ["PUT", "/api/v1/bookmarks"],
    ];
    for (const [method, path] of blocked) {
      expect((await call(method, path, method === "GET" ? undefined : { title: "x" })).status, `${method} ${path}`).toBe(403);
    }
    as(owner);
    expect((await call("GET", "/api/v1/bookmarks")).data[0].title).toBe("Mine");
  });

  it("cannot see or add locked items through a collection", async () => {
    const vault = (await call("POST", "/api/v1/vaults", { name: "Notes" })).data.id;
    const note = (await call("POST", `/api/v1/vaults/${vault}/notes`, { path: "/secret.md", content: "text" })).data.id;
    const collection = (await call("POST", "/api/v1/collections", { title: "C" })).data.id;
    await call("POST", `/api/v1/collections/${collection}/items`, { item_type: "note", item_id: note });
    await asGuest(["collections"]);
    expect((await call("GET", `/api/v1/collections/${collection}`)).data.items).toEqual([]);
    expect((await call("POST", `/api/v1/collections/${collection}/items`, { item_type: "note", item_id: note })).status).toBe(403);
  });

  it("sees no trashed files or storage paths, and cannot store a scriptable file type", async () => {
    const trashed = (await call("POST", "/api/v1/library", file)).data.id;
    await call("DELETE", `/api/v1/library/${trashed}`);
    await asGuest(["library"]);
    expect((await call("GET", `/api/v1/library/${trashed}`)).status).toBe(404);
    const added = await call("POST", "/api/v1/library", { ...file, pathname: "library/b/file-y.png", mime: "audio/a, text/html" });
    expect(added.status).toBe(201);
    const listed = (await call("GET", "/api/v1/library")).data;
    expect(listed).toMatchObject([{ id: added.data.id, mime: "application/octet-stream", published: 0 }]);
    expect(listed[0].pathname).toBeUndefined();
  });

  it("cannot change a Reading entry that already exists", async () => {
    db.exec("INSERT INTO bookmarks (id,user_id,title,url,kind,created_at,updated_at) VALUES ('rd_1','u1','Kept','https://example.test/a','reading','2026-01-01','2026-01-01')");
    await asGuest(["reading"]);
    const saved = await call("POST", "/api/v1/reading/save", { url: "https://example.test/a", quote: "added words" });
    expect(saved.data).toMatchObject({ id: "rd_1", created: false, highlight_id: null });
    expect([count("highlights"), count("articles")]).toEqual([0, 0]);
  });

  it("is told what it may open, records additions, and can sign out", async () => {
    await asGuest(["notes"]);
    const session = (await call("GET", "/api/v1/auth/session")).data;
    expect(session).toMatchObject({ user: { id: "guest", role: "guest" }, guest: { sections: ["notes"] } });
    await call("POST", "/api/v1/vaults", { name: "Guest vault" });
    expect((db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='guest.added'").get() as any).n).toBe(1);
    expect((await call("POST", "/api/v1/auth/logout")).status).toBe(204);
    expect((await call("GET", "/api/v1/vaults")).status).toBe(401);
  });

  it("lists only real section routes", () => {
    for (const rules of Object.values(GUEST_ALLOWED)) for (const rule of rules) expect(rule).toMatch(/^(GET|POST) \//);
  });
});

describe("PIN-locked notes", () => {
  it("never send their text, marks or PIN hash to a guest", async () => {
    const vault = (await call("POST", "/api/v1/vaults", { name: "Notes" })).data.id;
    const note = (await call("POST", `/api/v1/vaults/${vault}/notes`, { path: "/diary.md", content: "very secret words" })).data.id;
    await call("POST", `/api/v1/notes/${note}/marks`, { kind: "highlight", start: 0, quote: "very secret" });
    const lock = { salt: "salt-1", hash: "a".repeat(64) };
    expect((await call("PATCH", `/api/v1/notes/${note}/meta`, { lock })).status).toBe(204);
    await asGuest(["notes"]);
    for (const path of [`/api/v1/vaults/${vault}/notes?include=content`, `/api/v1/notes/${note}`, `/api/v1/notes/${note}/marks`]) {
      const text = JSON.stringify((await call("GET", path)).data);
      expect(text, path).not.toContain("secret");
      expect(text, path).not.toContain(lock.hash);
    }
    expect((await call("GET", `/api/v1/notes/${note}`)).data.locked).toBe(true);
    expect((await call("PATCH", `/api/v1/notes/${note}/meta`, { lock: null })).status).toBe(403);
    as(owner);
    expect((await call("GET", `/api/v1/notes/${note}`)).data).toMatchObject({ content: "very secret words", lock_hash: lock.hash });
  });
});

describe("ending a temporary password", () => {
  const vaults = async () => (await call("GET", "/api/v1/vaults")).status;

  it("stops at expiry", async () => {
    const pass = await asGuest(["notes"]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 59 * 60_000 });
    expect(await vaults()).toBe(200);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(await vaults()).toBe(401);
    expect((await guestLogin(pass.password)).status).toBe(401);
  });

  it("stops at once when cancelled", async () => {
    const pass = await asGuest(["notes"]);
    const guest = { cookie, csrf };
    as(owner);
    expect((await call("DELETE", `/api/v1/auth/guest-passes/${pass.id}`)).status).toBe(204);
    expect((await call("GET", "/api/v1/auth/guest-passes")).data).toEqual([]);
    as(guest);
    expect(await vaults()).toBe(401);
    expect((await guestLogin(pass.password)).status).toBe(401);
  });

  it.each(["changed", "recovered with a code"])("stops when the password is %s", async (how) => {
    const codes = (await call("POST", "/api/v1/auth/recovery-codes", { current_password: PASSWORD })).data.codes;
    const pass = await asGuest(["notes"]);
    const guest = { cookie, csrf };
    as(owner);
    const next = "a brand new long password";
    const done = how === "changed"
      ? await call("POST", "/api/v1/auth/password", { current_password: PASSWORD, new_password: next })
      : await call("POST", "/api/v1/auth/recover", { username: "owner", code: codes[0], new_password: next }, false);
    expect(done.status).toBe(204);
    as(guest);
    expect(await vaults()).toBe(401);
    expect((await guestLogin(pass.password)).status).toBe(401);
  });

  it("limits sign-in guesses", async () => {
    for (let i = 0; i < 10; i++) expect((await guestLogin("wrong guess")).status).toBe(401);
    expect((await guestLogin("wrong guess")).status).toBe(429);
  });
});
