#!/usr/bin/env node
// Full backup of D1 and private Blob, with checksums. Needs BLOB_READ_WRITE_TOKEN.
//   node scripts/backup.mjs create  <new-dir> [--reuse <older-dir>] [--sql <existing-export.sql>]
//   node scripts/backup.mjs verify  <dir>
//   node scripts/backup.mjs restore <dir>      --confirm restore     (copies files to new paths; restore D1 with restore-d1.mjs)
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { broker, brokerJson, brokerBytes } from "./backup-broker.mjs";
import { DatabaseSync } from "node:sqlite";

const [command, dir, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined;
const die = (message) => { console.error(message); process.exit(1); };
if (!["create", "verify", "restore"].includes(command) || !dir) die("usage: backup.mjs create|verify|restore <dir>");

const sha = (data) => createHash("sha256").update(data).digest("hex");
// Stored under the hash of the Blob path, so no path can escape the backup folder.
const fileFor = (root, pathname) => join(root, "blobs", sha(pathname));
const koofrRoot = "https://app.koofr.net/dav/Koofr";
const koofrAuth = () => { const user = process.env.KOOFR_USER, password = process.env.KOOFR_APP_PASSWORD; if (!user || !password) die("Set KOOFR_USER and KOOFR_APP_PASSWORD to back up Koofr Library files."); return "Basic " + Buffer.from(user + ":" + password).toString("base64"); };
async function koofrFile(method, pathname, body) { const response = await broker("koofr?path=" + encodeURIComponent(pathname), { method, body: method === "PUT" ? body : undefined, headers: body ? { "content-type": "application/octet-stream" } : {} }); return response; }

function open(sql) {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  db.exec(sql);
  return db;
}
/** Rewrites the export without sign-in data, password or PIN hashes, or stored provider keys. */
function scrub(text) {
  const db = open(text);
  const drop = ["sessions", "guest_sessions", "guest_passes", "recovery_codes", "password_resets", "login_attempts", "worker_credentials", "idempotency_keys", "provider_credentials", "infra_accounts"];
  const objects = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all();
  const tables = objects.filter((o) => o.type === "table");
  const has = (name) => tables.some((t) => t.name === name);
  // Triggers must not fire while rows are removed.
  for (const o of objects) if (o.type === "trigger") db.exec(`DROP TRIGGER "${o.name}"`);
  for (const name of drop) if (has(name)) db.exec(`DELETE FROM "${name}"`);
  for (const [table, column] of [["users", "password_hash"], ["files", "note_lock_hash"], ["jobs", "lease_token_hash"]]) {
    if (has(table) && db.prepare(`PRAGMA table_info("${table}")`).all().some((c) => c.name === column)) db.exec(`UPDATE "${table}" SET "${column}"=NULL`);
  }
  // Rows that pointed at something removed above.
  for (let bad; (bad = db.prepare("PRAGMA foreign_key_check").all()).length;) for (const row of bad) db.prepare(`DELETE FROM "${row.table}" WHERE rowid=?`).run(row.rowid);
  const out = ["PRAGMA defer_foreign_keys=TRUE;", ...tables.map((t) => `${t.sql};`)];
  for (const { name } of tables) {
    const columns = db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => `"${c.name}"`);
    const values = columns.map((c) => `quote(${c})`).join(` || ',' || `);
    for (const { v } of db.prepare(`SELECT ${values} AS v FROM "${name}"`).all()) out.push(`INSERT INTO "${name}" (${columns.join(",")}) VALUES(${v});`);
  }
  out.push(...objects.filter((o) => o.type !== "table").map((o) => `${o.sql};`));
  return out.join("\n") + "\n";
}

const wanted = (db) => [
  ...db.prepare("SELECT blob_pathname AS pathname, content_sha256 AS hash, content_bytes AS size, 'text/plain; charset=utf-8' AS type FROM articles WHERE blob_pathname IS NOT NULL").all(),
  ...db.prepare("SELECT pathname, NULL AS hash, size, mime AS type FROM library_files").all(),
];

if (command === "create") {
  if (existsSync(join(dir, "manifest.json"))) die("That folder already holds a backup.");
  mkdirSync(join(dir, "blobs"), { recursive: true, mode: 0o700 });
  const sqlFile = join(dir, "d1.sql");
  if (flag("--sql")) copyFileSync(flag("--sql"), sqlFile);
  else {\n    let state = await brokerJson("d1/export", {});\n    for (let attempt = 0; state.status !== "complete" && attempt < 120; attempt++) {\n      await new Promise(resolve => setTimeout(resolve, 1500));\n      state = await brokerJson("d1/export", state.bookmark ? { bookmark: state.bookmark } : {});\n    }\n    if (state.status !== "complete" || typeof state.signed_url !== "string") die("D1 export did not complete.");\n    const exported = await fetch(state.signed_url);\n    if (!exported.ok) die("D1 export download failed.");\n    writeFileSync(sqlFile, Buffer.from(await exported.arrayBuffer()), { mode: 0o600 });\n  }
  writeFileSync(sqlFile, scrub(readFileSync(sqlFile, "utf8")), { mode: 0o600 });
  const sql = readFileSync(sqlFile);
  const files = [], missing = [];
  for (const item of wanted(open(sql.toString()))) {
    const target = fileFor(dir, item.pathname);
    // Blob paths are never rewritten, so an older copy that still matches is reused without downloading.
    const older = flag("--reuse") && fileFor(flag("--reuse"), item.pathname);
    let data = older && existsSync(older) ? readFileSync(older) : null;
    if (data && item.hash && sha(data) !== item.hash) data = null;
    if (!data) {
      const { get } = await import("@vercel/blob");
      if (item.pathname.startsWith("koofr/")) { const found = await koofrFile("GET", item.pathname); data = Buffer.from(await found.arrayBuffer()); } else { const found = await get(item.pathname, { access: "private", token: token(), useCache: false }).catch(() => null); data = found?.stream ? Buffer.from(await new Response(found.stream).arrayBuffer()) : null; }
    }
    if (!data) { missing.push(item.pathname); continue; }
    writeFileSync(target, data, { mode: 0o600 });
    files.push({ pathname: item.pathname, type: item.type, size: data.length, sha256: sha(data) });
  }
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ created_at: new Date().toISOString(), sql_sha256: sha(sql), files, missing }, null, 2), { mode: 0o600 });
  console.log(`Saved D1 and ${files.length} files to ${dir}.`);
}

/** Exits non-zero on anything that would make a restore incomplete. */
function verify() {
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const sql = readFileSync(join(dir, "d1.sql"));
  const problems = [];
  if (!Array.isArray(manifest.files) || !Array.isArray(manifest.missing)) die("Backup manifest is invalid.");
  if (manifest.missing.length) problems.push(`${manifest.missing.length} referenced object(s) were missing when the backup was created`);
  if (sha(sql) !== manifest.sql_sha256) die("d1.sql does not match its checksum");
  const db = open(sql.toString());
  if (db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") problems.push("database integrity check failed");
  if (db.prepare("PRAGMA foreign_key_check").all().length) problems.push("broken references in the database");
  const saved = new Map(manifest.files.map((f) => [f.pathname, f]));
  for (const file of manifest.files) {
    const at = fileFor(dir, file.pathname);
    if (!existsSync(at) || sha(readFileSync(at)) !== file.sha256) problems.push(`damaged or absent: ${file.pathname}`);
  }
  for (const item of wanted(db)) {
    const file = saved.get(item.pathname);
    if (!file) problems.push(`not backed up: ${item.pathname}`);
    else if (item.hash && file.sha256 !== item.hash) problems.push(`differs from the database: ${item.pathname}`);
  }
  if (problems.length) die(problems.join("\n"));
  console.log(`OK: database and ${manifest.files.length} files verified.`);
  return manifest;
}

if (command === "verify") verify();
if (command === "restore") {
  if (flag("--confirm") !== "restore") die("Restore writes new file objects. Add: --confirm restore");
  const { files } = verify();
  const updates = [];
  for (const file of files) {
    const data = readFileSync(fileFor(dir, file.pathname));
    const extension = /\.[a-z0-9]{1,8}$/i.exec(file.pathname)?.[0] ?? "";
    let destination;
    if (file.pathname.startsWith("koofr/")) destination = `koofr/${crypto.randomUUID()}${extension}`;
    else if (file.pathname.startsWith("articles/")) destination = `articles/${file.pathname.split("/")[1]}/${crypto.randomUUID()}.txt`;
    else if (file.pathname.startsWith("library/")) destination = `library/${crypto.randomUUID()}/file${extension}`;
    else destination = `restored/${crypto.randomUUID()}/${file.pathname.split("/").pop()}`;

    if (destination.startsWith("koofr/")) {
      await koofrFile("PUT", destination, data);
      const check = await koofrFile("GET", destination);
      if (sha(Buffer.from(await check.arrayBuffer())) !== file.sha256) die("Koofr restore verification failed.");
    } else {
      await brokerBytes("restore/blob?pathname=" + encodeURIComponent(destination), "PUT", data, file.type);
      const restored = await brokerBytes("restore/blob?pathname=" + encodeURIComponent(destination), "GET");
      if (!restored || sha(restored) !== file.sha256) die("Blob restore verification failed.");
    }
    updates.push({ from: file.pathname, to: destination });
  }

  const sqlLiteral = (value) => "'" + value.replace(/'/g, "''") + "'";
  const statements = updates.map(({ from, to }) => {
    const table = from.startsWith("koofr/") || from.startsWith("library/") ? "library_files" : from.startsWith("articles/") ? "articles" : null;
    const column = table === "library_files" ? "pathname" : table === "articles" ? "blob_pathname" : null;
    return table ? `UPDATE "${table}" SET "${column}"=${sqlLiteral(to)} WHERE "${column}"=${sqlLiteral(from)};` : null;
  }).filter(Boolean);
  const restoreSql = readFileSync(join(dir, "d1.sql"), "utf8") + String.fromCharCode(10) + statements.join(String.fromCharCode(10));
  const recoveredDb = open(restoreSql);
  if (recoveredDb.prepare("PRAGMA integrity_check").get().integrity_check !== "ok" || recoveredDb.prepare("PRAGMA foreign_key_check").all().length) die("Rewritten recovery database failed integrity checks.");
  writeFileSync(join(dir, "restore-d1.sql"), restoreSql, { mode: 0o600 });
  writeFileSync(join(dir, "restore-map.json"), JSON.stringify(updates, null, 2), { mode: 0o600 });
  console.log(`Restored and verified ${files.length} files under new paths. Existing objects were not overwritten.`);
}
