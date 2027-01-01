import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Vercel Blob replaced by a map; `down` makes every call fail like an outage. */
const store = vi.hoisted(() => ({ files: new Map<string, string>(), down: false, options: [] as any[] }));
vi.mock("@vercel/blob", () => {
  const up = () => { if (store.down) throw new Error("secret-store-id unreachable"); };
  return {
    async put(path: string, body: string, options: unknown) { up(); store.options.push(options); store.files.set(path, body); return { pathname: path }; },
    async get(path: string, options: unknown) { up(); store.options.push(options); return store.files.has(path) ? { stream: new Response(store.files.get(path)).body } : null; },
    async del(paths: string[]) { up(); for (const p of paths) store.files.delete(p); },
  };
});
import worker, { passwordHash, toB64 } from "../src/index";

const ORIGIN = "https://app.example.test";
const PEPPER = "p".repeat(40);
const PASSWORD = "correct horse battery";
const dir = new URL("../migrations/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
const sql = (f: string) => readFileSync(new URL(f, dir), "utf8");

function d1(db: DatabaseSync) {
  return { async batch(statements: { run(): Promise<unknown> }[]) {
    db.exec("BEGIN");
    try { const out = []; for (const s of statements) out.push(await s.run()); db.exec("COMMIT"); return out; }
    catch (e) { db.exec("ROLLBACK"); throw e; }
  }, prepare(query: string) {
    let values: any[] = [];
    const statement = {
      bind(...next: any[]) { values = next; return statement; },
      async first() { return db.prepare(query).get(...values) ?? null; },
      async all() { return { results: db.prepare(query).all(...values) }; },
      async run() { return { meta: { changes: Number(db.prepare(query).run(...values).changes) } }; },
    };
    return statement;
  } };
}

let db: DatabaseSync, env: any, cookie = "", csrf = "";
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await worker.fetch(new Request(`https://api.example.test/api/v1/${path}`, {
    method, headers: { Origin: ORIGIN, Cookie: cookie, "X-CSRF-Token": csrf, ...headers }, body: body ? JSON.stringify(body) : undefined,
  }), env);
  const json = response.status === 204 ? null : (await response.json()) as any;
  return { status: response.status, data: json?.data, code: json?.error?.code, text: JSON.stringify(json), response };
}
const bookmark = async (tags: string[] = []) => {
  const id = (await call("POST", "bookmarks", { title: "A page", url: "https://example.test/a", tags })).data.id as string;
  db.prepare("UPDATE bookmarks SET kind='reading' WHERE id=?").run(id);
  return id;
};
const save = (id: string, content = "<p>Hello</p>") => call("POST", `reading/bookmarks/${id}/content`, { content, title: "Hello", word_count: 1 });
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const due = () => db.exec("UPDATE blob_deletions SET delete_after='2000-01-01T00:00:00.000Z'");

beforeEach(async () => {
  store.files.clear(); store.down = false; store.options = [];
  db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of files) db.exec(sql(f));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  db.prepare("INSERT INTO users (id,email,username,role,password_hash) VALUES ('u1','a@example.test','owner','owner',?)")
    .run(`pbkdf2_sha256$100000$${toB64(salt)}$${await passwordHash(PASSWORD, salt, PEPPER)}`);
  env = { DB: d1(db), ALLOWED_ORIGINS: ORIGIN, PASSWORD_PEPPER: PEPPER, BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_test_secret" };
  cookie = ""; csrf = "";
  const login = await call("POST", "auth/login", { username: "owner", password: PASSWORD });
  cookie = login.response.headers.get("set-cookie")!.split(";")[0]!;
  csrf = login.data.csrf_token;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("migration 0017", () => {
  it("keeps existing bookmarks as they were and indexes their tags", () => {
    const old = new DatabaseSync(":memory:");
    old.exec("PRAGMA foreign_keys = ON");
    for (const f of files.filter((f) => f < "0017")) old.exec(sql(f));
    old.exec(`INSERT INTO users (id,email) VALUES ('u1','a@example.test');
      INSERT INTO bookmarks (id,user_id,title,url,tags_json) VALUES ('bkm_1','u1','T','https://x.test','["News"," news ","",7]');
      INSERT INTO bookmarks (id,user_id,title,url,tags_json) VALUES ('bkm_2','u1','U','https://y.test','not json');`);
    const before = old.prepare("SELECT * FROM bookmarks ORDER BY id").all();
    old.exec(sql("0017_reading_library.sql"));
    expect(old.prepare("SELECT * FROM bookmarks ORDER BY id").all()).toEqual(before.map((b) => ({ ...b, folder_id: null })));
    expect(old.prepare("SELECT name FROM tags").all()).toEqual([{ name: "News" }]);
    expect(old.prepare("SELECT bookmark_id FROM bookmark_tags").all()).toEqual([{ bookmark_id: "bkm_1" }]);
    expect(old.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("existing bookmark API", () => {
  it("returns the same fields and keeps the tag index in step", async () => {
    const id = (await call("POST", "bookmarks", { title: "A page", url: "https://example.test/a", tags: ["a", "b"] })).data.id;
    const listed = (await call("GET", "bookmarks")).data[0];
    expect(Object.keys(listed)).toEqual(["id", "title", "url", "description", "tags_json", "visibility", "category", "sort_order", "created_at", "updated_at"]);
    await call("PATCH", `bookmarks/${id}`, { tags: ["b", "c"] });
    db.prepare("UPDATE bookmarks SET kind='reading' WHERE id=?").run(id);
    expect((await call("GET", "reading/tags")).data.map((t: any) => t.name)).toEqual(["b", "c"]);
  });
});

describe("article storage", () => {
  it("stores privately, reads back and reports usage without leaking paths", async () => {
    const id = await bookmark();
    const saved = await save(id);
    expect(saved.data).toMatchObject({ status: "ready", content_bytes: 12 });
    expect((await call("GET", `reading/bookmarks/${id}/content`)).data).toMatchObject({ format: "html", content: "<p>Hello</p>" });
    expect(store.options.every((o) => o.access === "private")).toBe(true);
    const all = saved.text + (await call("GET", `reading/bookmarks/${id}`)).text;
    expect(all).not.toContain("articles/");
    expect(all).not.toContain("secret");
    expect((await call("GET", "reading/usage")).data).toMatchObject({ used: 12, stored: 1, deletions_waiting: 0 });
  });

  it("replaces and deletes files without leaving orphans", async () => {
    const id = await bookmark();
    await save(id); await save(id);
    expect([store.files.size, count("blob_deletions")]).toEqual([1, 0]);
    await save(id, "<p>New</p>");
    expect([store.files.size, count("blob_deletions")]).toEqual([2, 1]);
    await worker.scheduled({}, env);
    expect([...store.files.values()]).toEqual(["<p>New</p>"]);
    expect((await call("DELETE", `reading/bookmarks/${id}/content`)).status).toBe(200);
    expect([store.files.size, count("blob_deletions")]).toEqual([0, 0]);
  });

  it("keeps data while in Trash and cleans everything when Trash is emptied", async () => {
    const id = await bookmark(["x"]);
    await save(id);
    await call("POST", `reading/bookmarks/${id}/highlights`, { quote: "Hello", start_offset: 0, end_offset: 5 });
    await call("DELETE", `bookmarks/${id}`);
    expect((await call("GET", `reading/bookmarks/${id}/content`)).status).toBe(404);
    expect(store.files.size).toBe(1);
    await call("DELETE", "trash");
    expect([count("articles"), count("highlights"), count("bookmark_tags"), count("blob_deletions")]).toEqual([0, 0, 0, 1]);
    await worker.scheduled({}, env);
    expect(store.files.size).toBe(0);
  });

  it("records an outage, keeps an older copy and retries deletions later", async () => {
    const id = await bookmark();
    store.down = true;
    const failed = await save(id);
    expect([failed.status, failed.code]).toEqual([503, "storage_unavailable"]);
    expect(failed.text).not.toContain("secret-store-id");
    expect((await call("GET", `reading/bookmarks/${id}`)).data.article).toMatchObject({ status: "failed", error_code: "storage_unavailable" });
    store.down = false; await save(id);
    store.down = true; await save(id, "changed");
    expect((await call("GET", `reading/bookmarks/${id}`)).data.article.status).toBe("ready");
    due(); await worker.scheduled({}, env);
    expect((await call("GET", "reading/usage")).data.deletions_failing).toBeGreaterThan(0);
    store.down = false; due(); await worker.scheduled({}, env);
    expect([store.files.size, count("blob_deletions")]).toEqual([1, 0]);
  });

  it("marks a lost file and restores it on the next save", async () => {
    const id = await bookmark();
    await save(id); store.files.clear();
    expect((await call("GET", `reading/bookmarks/${id}/content`)).code).toBe("content_missing");
    expect((await save(id)).data.status).toBe("ready");
    expect(store.files.size).toBe(1);
  });

  it("enforces limits and configuration", async () => {
    const id = await bookmark();
    expect((await save(id, "x".repeat(2_000_001))).status).toBe(413);
    env.ARTICLE_STORAGE_LIMIT_BYTES = "5";
    expect((await save(id)).status).toBe(507);
    delete env.ARTICLE_STORAGE_LIMIT_BYTES; delete env.BLOB_READ_WRITE_TOKEN;
    expect((await save(id)).code).toBe("storage_not_configured");
  });
});

describe("reading data and access", () => {
  it("tracks status, progress, sessions, annotations and folders", async () => {
    const id = await bookmark();
    expect((await call("PATCH", `reading/bookmarks/${id}/extraction`, { status: "extracting" })).data).toMatchObject({ status: "extracting", attempts: 1 });
    expect((await call("PATCH", `reading/bookmarks/${id}/extraction`, { status: "ready" })).status).toBe(422);
    await call("PATCH", `reading/bookmarks/${id}/progress`, { progress: 1 });
    const back = (await call("PATCH", `reading/bookmarks/${id}/progress`, { progress: 0.2, position: 40 })).data;
    expect(back).toMatchObject({ progress: 0.2, position: 40 });
    expect(back.finished_at).toBeTruthy();
    const session = (await call("POST", `reading/bookmarks/${id}/sessions`, {})).data.id;
    await call("PATCH", `reading/sessions/${session}`, { active_seconds: 30 });
    await call("PATCH", `reading/sessions/${session}`, { active_seconds: 10, ended: true });
    expect((await call("GET", `reading/bookmarks/${id}/sessions`)).data[0]).toMatchObject({ active_seconds: 30 });
    const mark = (await call("POST", `reading/bookmarks/${id}/highlights`, { quote: "q", start_offset: 1, end_offset: 2 })).data.id;
    expect((await call("POST", `reading/bookmarks/${id}/annotations`, { body: "n", highlight_id: mark })).status).toBe(201);
    const other = await bookmark();
    expect((await call("POST", `reading/bookmarks/${other}/annotations`, { body: "n", highlight_id: mark })).status).toBe(422);
    await call("DELETE", `reading/highlights/${mark}`);
    expect(count("annotations")).toBe(0);
    const folder = (await call("POST", "reading/folders", { name: "Later" })).data.id;
    expect((await call("POST", "reading/folders", { name: "later" })).status).toBe(409);
    await call("PATCH", `reading/bookmarks/${id}`, { folder_id: folder });
    await call("DELETE", `reading/folders/${folder}`);
    expect((await call("GET", `reading/bookmarks/${id}`)).data.folder_id).toBeNull();
  });

  it("is owner only, with CSRF and origin checks", async () => {
    const id = await bookmark();
    await save(id);
    expect((await call("GET", `reading/bookmarks/${id}/content`, undefined, { Cookie: "" })).status).toBe(401);
    expect((await call("PATCH", `reading/bookmarks/${id}/progress`, { progress: 0 }, { "X-CSRF-Token": "no" })).status).toBe(403);
    expect((await call("PATCH", `reading/bookmarks/${id}/progress`, { progress: 0 }, { Origin: "https://evil.test" })).status).toBe(403);
    db.exec("UPDATE users SET role='member'");
    expect((await call("GET", `reading/bookmarks/${id}/content`)).status).toBe(403);
  });
});

describe("extraction", () => {
  const page = (body: string) => new Response(`<html lang="en"><head><title>T</title></head><body><nav>Menu</nav><article>${body}</article></body></html>`, { headers: { "Content-Type": "text/html" } });
  const prose = `<p>${"A calm sentence about reading slowly. ".repeat(20)}<a href="javascript:x()">bad</a><img src="/i.png" onerror="x()"></p><script>x()</script>`;
  const run = (id: string) => call("POST", `reading/bookmarks/${id}/extract`, {});

  it("follows redirects and stores only safe HTML", async () => {
    const id = await bookmark();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "/b" } })).mockResolvedValueOnce(page(prose)));
    expect((await run(id)).status).toBe(200);
    const stored = [...store.files.values()][0]!;
    expect(stored).toContain('src="https://example.test/i.png"');
    expect(stored).not.toMatch(/script|onerror|javascript:|Menu/);
    vi.unstubAllGlobals();
  });
  it("refuses internal redirects and reports blocked pages, then retries", async () => {
    const id = await bookmark();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/" } }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(page(prose));
    vi.stubGlobal("fetch", fetcher);
    expect((await run(id)).code).toBe("unsafe_url");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await run(id)).code).toBe("blocked");
    expect((await run(id)).data.attempts).toBe(3);
    vi.unstubAllGlobals();
  });
  it("reuses the copy for a duplicate URL", async () => {
    const first = await bookmark(), second = await bookmark();
    const fetcher = vi.fn().mockResolvedValueOnce(page(prose));
    vi.stubGlobal("fetch", fetcher);
    await run(first);
    expect((await run(second)).status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
  it("lists the library and highlights with context", async () => {
    const id = await bookmark();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(page(prose)));
    await run(id);
    await call("POST", `reading/bookmarks/${id}/highlights`, { quote: "calm", start_offset: 2, end_offset: 6, prefix: "A ", suffix: " sent" });
    expect((await call("GET", "reading/library")).data[0].cover_url).toBe("https://example.test/i.png");
    expect((await call("GET", "reading/marks")).data[0].prefix).toBe("A ");
    vi.unstubAllGlobals();
  });
  it("saves like and archive without touching the bookmark", async () => {
    const id = await bookmark();
    await call("PATCH", `reading/bookmarks/${id}`, { liked: true });
    const got = (await call("GET", `reading/bookmarks/${id}`)).data.bookmark;
    expect(got.liked_at).toBeTruthy();
    expect(got.archived_at).toBeNull();
  });
});

describe("statistics, caching and limits", () => {
  it("counts only recorded reading, in the caller's time zone", async () => {
    const a = await bookmark(); await bookmark();
    const empty = (await call("GET", "reading/stats?offset=345")).data;
    expect(empty.totals).toMatchObject({ saved: 2, unread: 2, reading: 0, finished: 0, seconds: 0, measured_since: null });
    expect(empty.days).toEqual([]);
    await call("PATCH", `reading/bookmarks/${a}/progress`, { progress: 1 });
    const session = (await call("POST", `reading/bookmarks/${a}/sessions`, {})).data.id;
    // Claimed time cannot outrun the clock.
    await call("PATCH", `reading/sessions/${session}`, { active_seconds: 9999 });
    const stats = (await call("GET", "reading/stats?offset=345")).data;
    expect(stats.totals).toMatchObject({ unread: 1, finished: 1 });
    expect(stats.totals.seconds).toBeLessThanOrEqual(61);
    expect(stats.days[0].day).toBe(new Date(Date.now() + 345 * 60_000).toISOString().slice(0, 10));
    expect(stats.completed).toHaveLength(1);
    expect((await call("GET", "reading/history")).data).toMatchObject({ next: null, items: [{ bookmark_id: a }] });
  });
  it("answers an unchanged article without reading Blob", async () => {
    const id = await bookmark();
    await save(id);
    const first = await call("GET", `reading/bookmarks/${id}/content`);
    const tag = first.response.headers.get("etag")!;
    store.down = true;
    const again = await worker.fetch(new Request(`https://api.example.test/api/v1/reading/bookmarks/${id}/content`, { headers: { Cookie: cookie, "If-None-Match": tag } }), env);
    expect(again.status).toBe(304);
    const signedOut = await worker.fetch(new Request(`https://api.example.test/api/v1/reading/bookmarks/${id}/content`, { headers: { "If-None-Match": tag } }), env);
    expect(signedOut.status).toBe(401);
    expect((await call("GET", "reading/library")).data).toHaveLength(1);
  });
  it("rate limits extraction and keeps statistics private", async () => {
    const id = await bookmark();
    db.exec("DELETE FROM login_attempts");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 403 }));
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await call("POST", `reading/bookmarks/${id}/extract`, {})).status;
    expect(last).toBe(429);
    cookie = "";
    expect((await call("GET", "reading/stats")).status).toBe(401);
  });
});

describe("Reading is separate from Bookmarks", () => {
  const page = "<html><body><article><h1>T</h1><p>" + "Slow reading rewards attention. ".repeat(30) + "</p></article></body></html>";
  it("saves and highlights without touching bookmarks, once per page", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(page, { headers: { "Content-Type": "text/html" } }));
    const body = { url: "https://example.test/post", title: "T", quote: "Slow reading", prefix: "", suffix: " rewards" };
    const first = await call("POST", "reading/save", body);
    expect(first.data).toMatchObject({ created: true, article: true });
    expect((await call("POST", "reading/save", body)).data).toMatchObject({ id: first.data.id, created: false, highlight_id: null });
    expect((await call("GET", "bookmarks")).data).toEqual([]);
    expect((await call("GET", "reading/library")).data).toHaveLength(1);
    expect((await call("GET", "reading/marks")).data).toHaveLength(1);
    await call("POST", "bookmarks", { title: "Link", url: body.url });
    expect((await call("GET", "bookmarks")).data).toHaveLength(1);
    expect((await call("GET", "reading/library")).data).toHaveLength(1);
  });
  it("uses Instaparser for URL-only Reading saves and stores HTML for the Reader", async () => {
    env.INSTAPARSER_API_KEY = "instaparser-test-key";
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({
      url: "https://example.test/clean-story",
      title: "Clean story",
      site_name: "Example Journal",
      author: "A. Writer",
      description: "A concise excerpt",
      words: 260,
      thumbnail: "https://cdn.example.test/cover.jpg",
      images: ["https://cdn.example.test/cover.jpg", "https://cdn.example.test/chart.png"],
      html: "<h2>Clean story</h2><p>" + "A clean paragraph about useful reporting. ".repeat(30) + "</p><figure><img src=\\"https://cdn.example.test/chart.png\\" alt=\\"Chart\\"></figure>",
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const saved = await call("POST", "reading/save", { url: "https://example.test/clean-story" });
    expect(saved.status).toBe(201);
    expect(saved.data).toMatchObject({ article: true, created: true });
    expect(request).toHaveBeenCalledTimes(1);
    const [endpoint, init] = request.mock.calls[0]!;
    expect(endpoint).toBe("https://www.instaparser.com/api/1/article");
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer instaparser-test-key" });
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject({ url: "https://example.test/clean-story", output: "html", use_cache: true });
    const article = await call("GET", `reading/bookmarks/${saved.data.id}/content`);
    expect(article.data).toMatchObject({ format: "html" });
    expect(article.data.content).toContain("<h2>Clean story</h2>");
    expect((await call("GET", "reading/library")).data[0]).toMatchObject({
      title: "Clean story", author: "A. Writer", excerpt: "A concise excerpt",
      word_count: 260, cover_url: "https://cdn.example.test/cover.jpg",
    });
  });
  it("keeps the entry and highlight when the page cannot be fetched", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 403 }));
    const saved = await call("POST", "reading/save", { url: "https://example.test/x", quote: "words" });
    expect(saved.data).toMatchObject({ created: true, article: false });
    expect(saved.data.highlight_id).toBeTruthy();
    expect((await call("POST", "reading/save", { url: "javascript:alert(1)" })).status).toBe(422);
  });
  it("migration moves what was read and leaves bookmarks in place", () => {
    const old = new DatabaseSync(":memory:");
    old.exec("PRAGMA foreign_keys = ON");
    for (const f of files.filter((f) => f < "0021")) old.exec(sql(f));
    old.exec(`INSERT INTO users (id,email) VALUES ('u1','a@example.test');
      INSERT INTO bookmarks (id,user_id,title,url) VALUES ('read','u1','R','https://r.test'),('plain','u1','P','https://p.test');
      INSERT INTO articles (bookmark_id,user_id,blob_pathname) VALUES ('read','u1','articles/read/1.txt');
      INSERT INTO highlights (id,user_id,bookmark_id,quote,start_offset,end_offset,created_at,updated_at) VALUES ('h','u1','read','q',0,1,'t','t');`);
    old.exec(sql("0021_reading_separate_from_bookmarks.sql"));
    expect(old.prepare("SELECT id,kind FROM bookmarks ORDER BY id").all()).toEqual([
      { id: "plain", kind: "bookmark" }, { id: "rd_read", kind: "reading" }, { id: "read", kind: "bookmark" }]);
    for (const t of ["articles", "highlights"]) expect(old.prepare(`SELECT bookmark_id FROM ${t}`).get()).toEqual({ bookmark_id: "rd_read" });
    expect(old.prepare("SELECT COUNT(*) AS n FROM blob_deletions").get()).toEqual({ n: 0 });
  });
});

describe("independence, delete and retry", () => {
  const url = "https://example.test/same";
  const html = "<html><body><article><h1>T</h1><p>" + "Slow reading rewards attention. ".repeat(30) + "</p></article></body></html>";
  const ok = () => vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(html, { headers: { "Content-Type": "text/html" } }));
  const both = async () => ({
    bkm: (await call("POST", "bookmarks", { title: "Link", url })).data.id as string,
    rd: (await call("POST", "reading/save", { url, title: "Article" })).data.id as string,
  });
  const lists = async () => [(await call("GET", "bookmarks")).data.length, (await call("GET", "reading/library")).data.length];

  it("saving a bookmark creates no article and fetches nothing", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    await call("POST", "bookmarks", { title: "Link", url });
    expect(await lists()).toEqual([1, 0]);
    expect(count("articles")).toBe(0);
    expect(fetched).not.toHaveBeenCalled();
  });
  it("deletes each side without touching the other", async () => {
    ok();
    let { bkm, rd } = await both();
    expect((await call("DELETE", `reading/bookmarks/${bkm}`)).status).toBe(404);
    expect((await call("DELETE", `reading/bookmarks/${rd}`)).status).toBe(200);
    expect(await lists()).toEqual([1, 0]);
    ({ rd } = await both());
    await call("DELETE", `bookmarks/${bkm}`);
    expect(await lists()).toEqual([1, 1]);
  });
  it("edits reading tags only through reading", async () => {
    ok();
    const { bkm, rd } = await both();
    expect((await call("PATCH", `reading/bookmarks/${rd}`, { tags: ["x"] })).status).toBe(200);
    expect((await call("PATCH", `reading/bookmarks/${bkm}`, { tags: ["x"] })).status).toBe(404);
    expect((await call("PATCH", `bookmarks/${rd}`, { tags: ["y"] })).status).toBe(404);
    expect((await call("GET", "reading/library")).data[0].tags_json).toBe('["x"]');
  });
  it("shows a failed fetch in the list and succeeds on retry", async () => {
    const down = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 500 }));
    const rd = (await call("POST", "reading/save", { url })).data.id;
    expect((await call("GET", "reading/library")).data[0]).toMatchObject({ id: rd, article_status: "failed" });
    down.mockRestore(); ok();
    expect((await call("POST", `reading/bookmarks/${rd}/extract`, {})).status).toBe(200);
    expect((await call("GET", "reading/library")).data[0]).toMatchObject({ article_status: "ready", article_error: null });
  });
  it("keeps highlights and notes across a reload", async () => {
    ok();
    const rd = (await call("POST", "reading/save", { url })).data.id;
    const mark = (await call("POST", `reading/bookmarks/${rd}/highlights`, { quote: "Slow", start_offset: 0, end_offset: 4, color: "green" })).data.id;
    await call("POST", `reading/bookmarks/${rd}/annotations`, { body: "a note", highlight_id: mark });
    expect((await call("GET", `reading/marks?bookmark=${rd}`)).data[0]).toMatchObject({ id: mark, color: "green", note: "a note" });
  });
  it("opens an old link without allowing changes through it", async () => {
    ok();
    const id = await bookmark();
    db.exec(`INSERT INTO bookmarks (id,user_id,title,url,kind) VALUES ('rd_old','u1','T','${url}','reading')`);
    expect((await call("GET", "reading/bookmarks/old")).data.bookmark_id).toBe("rd_old");
    expect((await call("DELETE", "reading/bookmarks/old")).status).toBe(404);
    expect(id).toBeTruthy();
  });
  it("migration 0022 keeps failed reading records and leaves plain bookmarks alone", () => {
    const old = new DatabaseSync(":memory:");
    old.exec("PRAGMA foreign_keys = ON");
    for (const f of files.filter((f) => f < "0021")) old.exec(sql(f));
    old.exec(`INSERT INTO users (id,email) VALUES ('u1','a@example.test');
      INSERT INTO bookmarks (id,user_id,title,url) VALUES ('fail','u1','F','https://f.test'),('plain','u1','P','https://p.test');
      INSERT INTO articles (bookmark_id,user_id,status) VALUES ('fail','u1','failed');`);
    old.exec(sql("0021_reading_separate_from_bookmarks.sql"));
    old.exec(sql("0022_reading_keep_failed_saves.sql"));
    expect(old.prepare("SELECT id,kind FROM bookmarks ORDER BY id").all()).toEqual([
      { id: "fail", kind: "bookmark" }, { id: "plain", kind: "bookmark" }, { id: "rd_fail", kind: "reading" }]);
    expect(old.prepare("SELECT bookmark_id FROM articles").all()).toEqual([{ bookmark_id: "rd_fail" }]);
    expect(old.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});
