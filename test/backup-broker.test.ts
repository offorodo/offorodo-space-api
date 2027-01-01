// Runs the real backup and restore scripts against the real broker code, with Cloudflare,
// Koofr, Blob and GitHub faked. Nothing leaves this machine.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { backupBrokerRoutes } from "../src/backup-broker";

const blobs = new Map<string, Buffer>();
const staged = new Map<number, Buffer>();
vi.mock("@vercel/blob", () => ({
  createMultipartUpload: async () => ({ key: "k", uploadId: "u" }),
  uploadPart: async (_p: string, body: ArrayBuffer, o: { partNumber: number }) => { staged.set(o.partNumber, Buffer.from(body)); return { etag: "e", partNumber: o.partNumber }; },
  completeMultipartUpload: async (p: string, parts: { partNumber: number }[]) => { blobs.set(p, Buffer.concat(parts.map((x) => staged.get(x.partNumber)!))); staged.clear(); },
  get: async (p: string) => blobs.has(p) ? { stream: new Response(new Uint8Array(blobs.get(p)!)).body, blob: { contentType: "text/plain" } } : null,
  put: async (p: string, body: ReadableStream) => {
    if (blobs.has(p)) throw new Error("exists");
    blobs.set(p, Buffer.from(await new Response(body).arrayBuffer()));
    return { pathname: p };
  },
}));

const PROD = "647dd69b-6929-4083-9564-dd2e006d27cb";
const RESTORE_DB = "11111111-2222-3333-4444-555555555555";
const ARTICLE = "articles/bkm_1/aaaaaaaa-1111-2222-3333-444444444444.txt";
const LIBRARY = "library/bbbbbbbb-1111-2222-3333-444444444444/file.pdf";
const KOOFR = "koofr/cccccccc-1111-2222-3333-444444444444.epub";
const REPO = "offorodo/offorodo-space-api";
const sha = (d: string | Buffer) => createHash("sha256").update(d).digest("hex");

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
function token(workflow: string, extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const body = part({ alg: "RS256", kid: "k1" }) + "." + part({
    iss: "https://token.actions.githubusercontent.com", aud: "offorodo-backup", repository: REPO, ref: "refs/heads/main",
    workflow_ref: `${REPO}/.github/workflows/${workflow}.yml@refs/heads/main`, event_name: "workflow_dispatch",
    iat: now, nbf: now, exp: now + 300, ...extra,
  });
  return body + "." + sign("RSA-SHA256", Buffer.from(body), keys.privateKey).toString("base64url");
}

const env = { CF_ACCOUNT_ID: "acc", CF_API_TOKEN: "t", BLOB_READ_WRITE_TOKEN: "b", KOOFR_USER: "u", KOOFR_APP_PASSWORD: "p" } as any;
const koofr = new Map<string, Buffer>();
let restored = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
const realFetch = globalThis.fetch;
let server: Server, base = "", upload = Buffer.alloc(0), exportSql = "";
let exportFailure: Response | null = null;

function seed() {
  blobs.clear(); koofr.clear();
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync("migrations").sort()) db.exec(readFileSync(join("migrations", f), "utf8"));
  const at = "2027-01-01T00:00:00.000Z", body = "article body".repeat(500);
  db.exec("INSERT INTO users (id,email) VALUES ('usr_1','a@example.com'); UPDATE users SET password_hash='SECRET-HASH'");
  db.exec("INSERT INTO bookmarks (id,user_id,title,url) VALUES ('bkm_1','usr_1','t','https://example.com')");
  db.prepare("INSERT INTO articles (bookmark_id,user_id,status,blob_pathname,content_bytes,content_sha256) VALUES ('bkm_1','usr_1','ready',?,?,?)").run(ARTICLE, body.length, sha(body));
  const add = db.prepare("INSERT INTO library_files (id,user_id,pathname,name,mime,size,created_at) VALUES (?,'usr_1',?,?,'application/pdf',3,?)");
  add.run("f1", LIBRARY, "a.pdf", at); add.run("f2", KOOFR, "b.epub", at);
  blobs.set(ARTICLE, Buffer.from(body)); blobs.set(LIBRARY, Buffer.from("pdf".repeat(1000)));
  koofr.set("Offorodo/library/" + KOOFR.slice(6), Buffer.from("epu".repeat(1000)));
  const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all() as { name: string; sql: string }[];
  const out = tables.map((t) => t.sql + ";");
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) {
    const cols = db.prepare(`PRAGMA table_info("${name}")`).all().map((c: any) => `"${c.name}"`);
    for (const { v } of db.prepare(`SELECT ${cols.map((c) => `quote(${c})`).join("||','||")} AS v FROM "${name}"`).all() as { v: string }[]) out.push(`INSERT INTO "${name}" VALUES(${v});`);
  }
  // Tables before the indexes and triggers that depend on them.
  exportSql = "PRAGMA defer_foreign_keys=TRUE;\n" + [...out.filter((s) => /^CREATE TABLE/i.test(s)), ...out.filter((s) => /^INSERT/.test(s)), ...out.filter((s) => /^CREATE (?!TABLE)/i.test(s))].join("\n");
}

async function fakeFetch(input: any, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input)), method = init.method ?? "GET";
  const ok = (result: unknown) => Response.json({ success: true, result });
  if (url.host === "token.actions.githubusercontent.com") return Response.json({ keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid: "k1" }] });
  if (url.host === "api.cloudflare.com") {
    if (url.pathname.endsWith("/export")) return exportFailure ?? ok({ status: "complete", result: { signed_url: base + "/signed" } });
    if (url.pathname.endsWith("/d1/database")) return ok({ uuid: RESTORE_DB, name: JSON.parse(String(init.body)).name });
    if (url.pathname.endsWith(RESTORE_DB)) return ok({ name: "offorodo-restore-20270101000000" });
    if (url.pathname.endsWith("/import")) {
      const { action } = JSON.parse(String(init.body));
      if (action === "init") return ok({ upload_url: base + "/upload", filename: "x.sql" });
      restored.exec(upload.toString());
      return ok({ status: "complete" });
    }
    return ok({ name: "offorodo-space-db" });
  }
  if (url.host === "app.koofr.net") {
    const path = url.pathname.replace("/dav/Koofr/", "");
    if (method === "MKCOL") return new Response(null, { status: 201 });
    if (method === "PROPFIND") return new Response([...koofr.keys()].filter((k) => k.startsWith(path + "/")).join("\n"), { status: 207 });
    if (method === "PUT") { koofr.set(path, Buffer.from(await new Response(init.body).arrayBuffer())); return new Response(null, { status: 201 }); }
    if (method === "DELETE") { koofr.delete(path); return new Response(null, { status: 204 }); }
    return koofr.has(path) ? new Response(new Uint8Array(koofr.get(path)!)) : new Response(null, { status: 404 });
  }
  return realFetch(input, init);
}

const call = (path: string, workflow: string, init: RequestInit = {}, claims = {}) => {
  const url = new URL("https://worker.test/api/internal/backup/" + path);
  return backupBrokerRoutes(new Request(url, { ...init, headers: { authorization: "Bearer " + token(workflow, claims) } }), env, url) as Promise<Response>;
};

beforeEach(() => { exportFailure = null; seed(); restored.close(); restored = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false }); });
beforeAll(async () => {
  vi.stubGlobal("fetch", fakeFetch);
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    const data = Buffer.concat(chunks), url = new URL(req.url!, base);
    if (url.pathname === "/token") return res.end(JSON.stringify({ value: token(url.searchParams.get("w")!) }));
    if (url.pathname === "/signed") return res.end(exportSql);
    if (url.pathname === "/upload") { upload = data; res.setHeader("etag", `"${createHash("md5").update(data).digest("hex")}"`); return res.end(); }
    const out = (await backupBrokerRoutes(new Request(url, { method: req.method, headers: req.headers as any, body: data.length ? data : undefined }), env, url))!;
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterAll(() => { server.close(); vi.unstubAllGlobals(); });

describe("backup broker authorization", () => {
  const importInto = (database_id: string) => call("restore/d1/import", "restore", { method: "POST", body: JSON.stringify({ database_id, action: "init", etag: "0".repeat(32) }) });
  it("never imports into production or a database that is not a recovery copy", async () => {
    expect((await importInto(PROD)).status).toBe(403);
    expect((await importInto("99999999-2222-3333-4444-555555555555")).status).toBe(403);
  });
  it("rejects other repositories, branches, workflows and scheduled restores", async () => {
    for (const claims of [{ repository: "x/y" }, { ref: "refs/heads/dev" }, { aud: "other" }]) expect((await call("d1/export", "backup", { method: "POST" }, claims)).status).toBe(401);
    expect((await call("d1/export", "restore", { method: "POST" })).status).toBe(401);
    expect((await call("restore/d1/create", "restore", { method: "POST" }, { event_name: "schedule" })).status).toBe(401);
  });
  it("stops each workflow damaging what the other protects", async () => {
    const q = (p: string) => encodeURIComponent(p);
    expect((await call("koofr?path=" + q(KOOFR), "backup", { method: "DELETE" })).status).toBe(400);
    expect((await call("koofr?path=" + q(KOOFR), "backup", { method: "PUT", body: "x" })).status).toBe(400);
    expect((await call("restore/koofr?path=" + q("Offorodo/backups/daily/offorodo-a.tar.gz"), "restore", { method: "DELETE" })).status).toBe(400);
    expect((await call("blob?pathname=" + q(ARTICLE), "backup", { method: "PUT", body: "x" })).status).toBe(403);
    koofr.set("Offorodo/library/" + KOOFR.slice(6), Buffer.from("epu"));
    expect((await call("restore/koofr?path=" + q(KOOFR), "restore", { method: "PUT", body: "x" })).status).toBe(409);
  });
});

describe("backup broker upstream diagnostics", () => {
  it("logs Cloudflare D1 export status and error codes without logging response messages", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    exportFailure = Response.json({ success: false, errors: [{ code: 10000, message: "sensitive upstream detail" }] }, { status: 403 });
    try {
      const response = await call("d1/export", "backup", { method: "POST", body: "{}" });
      expect(response.status).toBe(502);
      const output = log.mock.calls.flat().join(" ");
      expect(output).toContain("d1_export");
      expect(output).toContain("403");
      expect(output).toContain("10000");
      expect(output).not.toContain("sensitive upstream detail");
    } finally {
      exportFailure = null;
      log.mockRestore();
    }
  });
});

describe("backup and restore end to end", () => {
  it.each([["whole", ""], ["in parts", "2048"]])("backs up and restores into a separate database, uploading %s", async (_label, chunk) => {
    const dir = mkdtempSync(join(tmpdir(), "broker-e2e-"));
    const run = (workflow: string, script: string, ...args: string[]) => new Promise<void>((done, fail) => {
      const child = spawn(process.execPath, [join(process.cwd(), "scripts", script), ...args], { cwd: dir, env: {
        ...process.env, BACKUP_BROKER_URL: base, BACKUP_WORKFLOW: workflow === "restore" ? "restore" : "",
        ACTIONS_ID_TOKEN_REQUEST_URL: `${base}/token?w=${workflow}`, BACKUP_CHUNK_BYTES: chunk, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x" } });
      let log = "";
      child.stderr.on("data", (d) => log += d);
      child.on("close", (code) => code ? fail(new Error(script + " " + args[0] + ": " + log)) : done());
    });
    try {
      const name = "offorodo-2027-01-01T00-00-00Z.tar.gz";
      await run("backup", "backup.mjs", "create", "out");
      await run("backup", "backup.mjs", "verify", "out");
      expect(readFileSync(join(dir, "out/d1.sql"), "utf8")).not.toContain("SECRET-HASH");
      await new Promise((done) => spawn("tar", ["-czf", name, "-C", "out", "."], { cwd: dir }).on("close", done));
      await run("backup", "koofr-backup.mjs", "push", name);
      await run("restore", "koofr-backup.mjs", "pull", "daily/" + name, "got.tar.gz");
      await run("restore", "backup.mjs", "restore", "out", "--confirm", "restore");
      await run("restore", "restore-d1.mjs", "out");
      expect(koofr.get("Offorodo/backups/daily/" + name)!.equals(readFileSync(join(dir, name)))).toBe(true);
      expect([...koofr.keys()].filter((k) => k.startsWith("Offorodo/tmp/"))).toEqual([]);
      const paths = restored.prepare("SELECT pathname AS p FROM library_files UNION ALL SELECT blob_pathname FROM articles").all().map((r: any) => r.p);
      expect(paths).toHaveLength(3);
      for (const p of paths) expect([ARTICLE, LIBRARY, KOOFR]).not.toContain(p);
      expect(blobs.get(ARTICLE)!.toString()).toBe("article body".repeat(500));
      // Every copy, split or not, is byte for byte the original.
      const copies = [...blobs].filter(([k]) => k !== ARTICLE && k !== LIBRARY).map(([, v]) => v.toString()).sort();
      expect(copies).toEqual(["article body".repeat(500), "pdf".repeat(1000)]);
      const library = [...koofr].filter(([k]) => k.startsWith("Offorodo/library/")).map(([, v]) => v.toString());
      expect(library).toEqual(["epu".repeat(1000), "epu".repeat(1000)]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
});
