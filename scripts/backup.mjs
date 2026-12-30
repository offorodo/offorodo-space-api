#!/usr/bin/env node
// Full backup of D1 and private Blob, with checksums. Needs BLOB_READ_WRITE_TOKEN.
//   node scripts/backup.mjs create  <new-dir> [--reuse <older-dir>] [--sql <existing-export.sql>]
//   node scripts/backup.mjs verify  <dir>
//   node scripts/backup.mjs restore <dir>      (re-uploads the files; restore D1 with wrangler first)
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const [command, dir, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined;
const die = (message) => { console.error(message); process.exit(1); };
if (!["create", "verify", "restore"].includes(command) || !dir) die("usage: backup.mjs create|verify|restore <dir>");

const sha = (data) => createHash("sha256").update(data).digest("hex");
// Stored under the hash of the Blob path, so no path can escape the backup folder.
const fileFor = (root, pathname) => join(root, "blobs", sha(pathname));
const token = () => process.env.BLOB_READ_WRITE_TOKEN || die("Set BLOB_READ_WRITE_TOKEN.");

function open(sql) {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  db.exec(sql);
  return db;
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
  else if (spawnSync("npx", ["wrangler", "d1", "export", "offorodo-space-db", "--remote", "--output", sqlFile], { stdio: "inherit", shell: process.platform === "win32" }).status !== 0) die("D1 export failed.");
  // The export holds the password hash and session records.
  chmodSync(sqlFile, 0o600);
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
      const found = await get(item.pathname, { access: "private", token: token(), useCache: false }).catch(() => null);
      data = found?.stream ? Buffer.from(await new Response(found.stream).arrayBuffer()) : null;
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
  const { files } = verify();
  const { put } = await import("@vercel/blob");
  for (const file of files) {
    await put(file.pathname, readFileSync(fileFor(dir, file.pathname)), { access: "private", token: token(), addRandomSuffix: false, allowOverwrite: true, contentType: file.type });
  }
  console.log(`Restored ${files.length} files.`);
}
