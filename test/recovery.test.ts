import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const recover = async (code: string, password: string, username = "owner") =>
  (await call("POST", "/api/v1/auth/recover", { username, code, new_password: password }, false)).status;
const makeCodes = async () => (await call("POST", "/api/v1/auth/recovery-codes", { current_password: PASSWORD })).data.codes as string[];
const NEXT = "a brand new long password";

describe("emailed reset link", () => {
  let mail: { to: string[]; text: string }[] = [];
  const ask = async (username = "owner") => (await call("POST", "/api/v1/auth/forgot", { username }, false)).status;
  const reset = async (token: string, password = NEXT) => (await call("POST", "/api/v1/auth/reset", { token, new_password: password }, false)).status;
  const token = () => mail.at(-1)!.text.match(/#reset=([\w-]+)/)![1];
  beforeEach(() => {
    mail = [];
    Object.assign(env, { RESEND_API_KEY: "key", RECOVERY_EMAIL: "me@example.test" });
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => { mail.push(JSON.parse(init.body)); return new Response("{}"); });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("sends only to the recovery address, and only for the owner, with the same answer", async () => {
    expect(await ask("someone")).toBe(204);
    expect(mail).toEqual([]);
    expect(await ask()).toBe(204);
    expect(mail[0].to).toEqual(["me@example.test"]);
    expect(mail[0].text).toContain(`${ORIGIN}/login#reset=`);
    expect(JSON.stringify(db.prepare("SELECT * FROM password_resets").all())).not.toContain(token());
  });

  it("resets once and ends old sessions", async () => {
    await ask();
    const link = token();
    expect(await reset(link, "short")).toBe(422);
    expect(await reset(link)).toBe(204);
    expect((await call("GET", "/api/v1/overview")).status).toBe(401);
    expect(await reset(link, "another long password")).toBe(401);
    expect(await login(NEXT)).toBe(200);
  });

  it("expires after 15 minutes", async () => {
    await ask();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 16 * 60_000 });
    expect(await reset(token())).toBe(401);
  });

  it("stops working when the password is changed", async () => {
    await ask();
    expect((await call("POST", "/api/v1/auth/password", { current_password: PASSWORD, new_password: NEXT })).status).toBe(204);
    expect(await reset(token(), "another long password")).toBe(401);
  });

  it("limits requests", async () => {
    for (let i = 0; i < 5; i++) await ask();
    expect(await ask()).toBe(429);
  });

  it("says so when email is not set up", async () => {
    delete env.RESEND_API_KEY;
    expect(await ask()).toBe(503);
  });
});

describe("password recovery", () => {
  it("needs a session and the current password to make codes", async () => {
    expect((await call("POST", "/api/v1/auth/recovery-codes", { current_password: PASSWORD }, false)).status).toBe(401);
    expect((await call("POST", "/api/v1/auth/recovery-codes", { current_password: "wrong" })).status).toBe(403);
  });

  it("stores only hashes", async () => {
    const codes = await makeCodes();
    expect(new Set(codes).size).toBe(8);
    const stored = JSON.stringify(db.prepare("SELECT * FROM recovery_codes").all());
    for (const code of codes) expect(stored).not.toContain(code);
  });

  it("sets a new password once per code and ends old sessions", async () => {
    const [code] = await makeCodes();
    expect(await recover(code.toLowerCase().replaceAll("-", " "), NEXT)).toBe(204);
    expect((await call("GET", "/api/v1/overview")).status).toBe(401);
    expect(await login(PASSWORD)).toBe(401);
    expect(await login(NEXT)).toBe(200);
    expect(await recover(code, "another long password")).toBe(401);
    expect((await call("GET", "/api/v1/auth/recovery-codes")).data.remaining).toBe(7);
  });

  it("refuses wrong names, wrong codes and short passwords without spending a code", async () => {
    const [code] = await makeCodes();
    expect(await recover(code, NEXT, "someone")).toBe(401);
    expect(await recover("AAAA-AAAA-AAAA-AAAA", NEXT)).toBe(401);
    expect(await recover(code, "short")).toBe(422);
    expect(await recover(code, NEXT)).toBe(204);
  });

  it("retires the old set when a new one is made", async () => {
    const [old] = await makeCodes();
    await makeCodes();
    expect(await recover(old, NEXT)).toBe(401);
  });

  it("limits guesses", async () => {
    for (let i = 0; i < 10; i++) await recover("AAAA-AAAA-AAAA-AAAA", NEXT);
    expect(await recover("AAAA-AAAA-AAAA-AAAA", NEXT)).toBe(429);
  });
});
