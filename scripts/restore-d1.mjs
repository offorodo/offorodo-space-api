#!/usr/bin/env node
// Restore a verified D1 export into a NEW database. Never targets the production database.
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("usage: restore-d1.mjs <verified-backup-directory>");
const suffix = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
const databaseName = "offorodo-restore-" + suffix;
const run = (args) => {
  const result = spawnSync("npx", ["wrangler", ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const output = (result.stdout ?? "") + "\n" + (result.stderr ?? "");
  if (result.status !== 0) throw new Error("Wrangler D1 operation failed. Check the workflow log.");
  return output;
};

const created = run(["d1", "create", databaseName]);
const databaseId = created.match(/database_id\s*=\s*["']([0-9a-f-]{36})["']/i)?.[1]
  ?? created.match(/"database_id"\s*:\s*"([0-9a-f-]{36})"/i)?.[1];
if (!databaseId) throw new Error("Created D1 database, but could not read its ID from Wrangler output.");

const configPath = join(dir, "wrangler.restore.jsonc");
writeFileSync(configPath, JSON.stringify({
  name: "offorodo-space-restore",
  compatibility_date: "2026-12-21",
  d1_databases: [{ binding: "DB", database_name: databaseName, database_id: databaseId, migrations_dir: "migrations" }],
}, null, 2), { mode: 0o600 });

const sqlFile = join(dir, existsSync(join(dir, "restore-d1.sql")) ? "restore-d1.sql" : "d1.sql");
run(["d1", "execute", databaseName, "--remote", "--file", sqlFile, "--config", configPath]);
const restoredObjects = existsSync(join(dir, "restore-map.json")) ? JSON.parse((await import("node:fs")).readFileSync(join(dir, "restore-map.json"), "utf8")).length : 0;
const result = { database_name: databaseName, database_id: databaseId, created_at: new Date().toISOString(), restored_objects: restoredObjects, production_overwritten: false };
writeFileSync(join(dir, "restore-result.json"), JSON.stringify(result, null, 2), { mode: 0o600 });
console.log(JSON.stringify(result));
