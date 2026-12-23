import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { credentialStatus, saveCredential, withCredentials } from "../src/credentials";

it("stores keys encrypted and never reports values", async () => {
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
  const env: any = { SECRETS_KEY: "k".repeat(32), DB: { prepare(sql: string) {
    let v: any[] = [];
    const s = { bind(...n: any[]) { v = n; return s; }, async all() { return { results: db.prepare(sql).all(...v) }; }, async run() { db.prepare(sql).run(...v); } };
    return s;
  } } };
  await saveCredential(env, "u1", "RENDER_API_KEY", "secret-value");
  expect(JSON.stringify(db.prepare("SELECT * FROM provider_credentials").all())).not.toContain("secret-value");
  expect((await withCredentials(env, "u1")).RENDER_API_KEY).toBe("secret-value");
  expect(JSON.stringify(await credentialStatus(env, "u1"))).not.toContain("secret-value");
  await saveCredential(env, "u1", "RENDER_API_KEY", "");
  expect((await withCredentials(env, "u1")).RENDER_API_KEY).toBeUndefined();
});
