#!/usr/bin/env node
// Restore a verified SQL snapshot into a newly created D1 database via the Worker broker.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brokerJson } from "./backup-broker.mjs";

const dir = process.argv[2];
if (!dir) throw new Error("usage: restore-d1.mjs <verified-backup-directory>");
const suffix = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
const databaseName = "offorodo-restore-" + suffix;
const database = await brokerJson("restore/d1/create", { name: databaseName });
if (!database.database_id) throw new Error("Worker did not create a separate restore database.");

const sqlFile = join(dir, existsSync(join(dir, "restore-d1.sql")) ? "restore-d1.sql" : "d1.sql");
const sql = readFileSync(sqlFile);
const etag = createHash("md5").update(sql).digest("hex");
const init = await brokerJson("restore/d1/import", { database_id: database.database_id, action: "init", etag });
if (!init.upload_url || !init.filename) throw new Error("Cloudflare did not return a D1 import upload URL.");
const uploaded = await fetch(init.upload_url, { method: "PUT", body: sql });
const uploadedEtag = uploaded.headers.get("etag")?.replace(/"/g, "").toLowerCase();
if (!uploaded.ok || uploadedEtag !== etag) throw new Error("D1 SQL upload failed checksum verification.");

let state = await brokerJson("restore/d1/import", { database_id: database.database_id, action: "ingest", etag, filename: init.filename });
for (let attempt = 0; state.status !== "complete" && attempt < 1200; attempt++) {
  if (state.status === "error") throw new Error("Cloudflare reported a D1 restore import error.");
  if (!state.at_bookmark) throw new Error("D1 restore returned no polling bookmark.");
  await new Promise(resolve => setTimeout(resolve, 1500));
  state = await brokerJson("restore/d1/import", { database_id: database.database_id, action: "poll", bookmark: state.at_bookmark });
}
if (state.status !== "complete") throw new Error("D1 restore import did not complete before timeout.");

const restoredObjects = existsSync(join(dir, "restore-map.json")) ? JSON.parse(readFileSync(join(dir, "restore-map.json"), "utf8")).length : 0;
const result = { database_name: databaseName, database_id: database.database_id, created_at: new Date().toISOString(), restored_objects: restoredObjects, production_overwritten: false };
writeFileSync(join(dir, "restore-result.json"), JSON.stringify(result, null, 2), { mode: 0o600 });
console.log(JSON.stringify(result));
