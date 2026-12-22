import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import spec from "../contract/openapi.json";

const sql = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8");
const open = () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(sql("0001_initial.sql"));
  return db;
};
const upgrade = (db: DatabaseSync) => db.exec(sql("0002_app_foundation.sql"));
const job = (db: DatabaseSync, id: string, kind: string, status = "queued") =>
  db.prepare("INSERT INTO jobs (id, user_id, kind, status) VALUES (?, 'u1', ?, ?)").run(id, kind, status);

describe("migration 0002", () => {
  it("keeps 0001 data when upgrading", () => {
    const db = open();
    db.exec(`
      INSERT INTO users (id, email) VALUES ('u1', 'a@example.test');
      INSERT INTO vaults (id, user_id, name) VALUES ('v1', 'u1', 'main');
      INSERT INTO files (id, vault_id, path, name, kind) VALUES ('f1', 'v1', '/a.md', 'a.md', 'file');
      INSERT INTO jobs (id, user_id, kind, status, checkpoint_json) VALUES ('j1', 'u1', 'backup', 'completed', '{"n":1}');
      INSERT INTO jobs (id, user_id, kind, status, error_message) VALUES ('j2', 'u1', 'reindex', 'running', 'boom "x"');
    `);
    upgrade(db);
    expect(db.prepare("SELECT path, current_version, deleted_at FROM files").get()).toMatchObject({ path: "/a.md", current_version: 1, deleted_at: null });
    expect(db.prepare("SELECT role FROM users").get()).toMatchObject({ role: "member" });
    const jobs = db.prepare("SELECT id, status, checkpoint_json, error_json FROM jobs ORDER BY id").all();
    expect(jobs).toMatchObject([{ id: "j1", status: "succeeded", checkpoint_json: '{"n":1}' }, { id: "j2", status: "queued" }]);
    expect(JSON.parse(String(jobs[1]!.error_json)).message).toBe('boom "x"');
    expect(db.prepare("SELECT COUNT(*) AS n FROM jobs_legacy_0001").get()).toMatchObject({ n: 2 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("accepts exactly the contract job types and states", () => {
    const db = open();
    upgrade(db);
    db.exec("INSERT INTO users (id, email) VALUES ('u1', 'a@example.test')");
    const { JobType, JobStatus } = spec.components.schemas;
    JobType.enum.forEach((kind, i) => job(db, `k${i}`, kind));
    JobStatus.enum.forEach((status, i) => job(db, `s${i}`, "backup", status));
    expect(() => job(db, "bad", "backup", "completed")).toThrow(/CHECK/);
    expect(() => job(db, "bad", "unknown")).toThrow(/CHECK/);
  });

  it("allows one owner, unique usernames and bounded content and parts", () => {
    const db = open();
    upgrade(db);
    db.exec("INSERT INTO users (id, email, username, role) VALUES ('u1', 'a@example.test', 'owner', 'owner')");
    expect(() => db.exec("INSERT INTO users (id, email, role) VALUES ('u2', 'b@example.test', 'owner')")).toThrow(/UNIQUE/);
    expect(() => db.exec("INSERT INTO users (id, email, username) VALUES ('u3', 'c@example.test', 'OWNER')")).toThrow(/UNIQUE/);
    db.exec("INSERT INTO vaults (id, user_id, name) VALUES ('v1', 'u1', 'main')");
    const note = db.prepare("INSERT INTO files (id, vault_id, path, name, kind, content) VALUES (?, 'v1', ?, 'n', 'file', ?)");
    note.run("f1", "/ok", "é".repeat(262144));
    expect(() => note.run("f2", "/big", "é".repeat(262145))).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO storage_objects (id, user_id, sha256, size_bytes, part_size, parts_total) VALUES ('o', 'u1', ?, 1, 16777217, 1)").run("a".repeat(64))).toThrow(/CHECK/);
  });
});
