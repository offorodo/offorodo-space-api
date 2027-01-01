#!/usr/bin/env node
// Koofr archive retention, with all credentials held by the Worker.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { broker, koofrUpload } from "./backup-broker.mjs";

const KEEP = { daily: 7, weekly: 4, monthly: 6 };
const sha = (data) => createHash("sha256").update(data).digest("hex");
async function dav(method, path, body) {
  const route = process.env.BACKUP_WORKFLOW === "restore" ? "restore/koofr" : "koofr";
  const remotePath = path === "Offorodo" || path.startsWith("Offorodo/") ? path : "Offorodo/backups/" + path;
  const response = await broker(route + "?path=" + encodeURIComponent(remotePath), {
    method, body: method === "PUT" ? body : undefined,
    headers: method === "PROPFIND" ? { depth: "1" } : method === "PUT" ? { "content-type": "application/octet-stream" } : {},
  });
  return response;
}
async function names(tier) {
  const response = await dav("PROPFIND", tier);
  const xml = await response.text();
  return [...new Set((xml.match(/offorodo-[\w-]+\.tar\.gz(?!\.sha256)/g) ?? []))].sort();
}
const download = async (path) => Buffer.from(await (await dav("GET", path)).arrayBuffer());

const [command, a, b] = process.argv.slice(2);
if (command === "push") {
  const data = readFileSync(a), name = basename(a), now = new Date();
  const tiers = ["daily", ...(now.getUTCDay() === 0 ? ["weekly"] : []), ...(now.getUTCDate() === 1 ? ["monthly"] : [])];
  for (const folder of ["Offorodo", "Offorodo/backups", ...tiers.map((tier) => "Offorodo/backups/" + tier)]) await dav("MKCOL", folder).catch(() => {});
  for (const tier of tiers) {
    await koofrUpload("Offorodo/backups/" + tier + "/" + name, data);
    await dav("PUT", tier + "/" + name + ".sha256", Buffer.from(sha(data)));
    if (sha(await download(tier + "/" + name)) !== sha(data)) throw new Error("Uploaded archive does not match");
    for (const old of (await names(tier)).slice(0, -KEEP[tier])) {
      await dav("DELETE", tier + "/" + old);
      await dav("DELETE", tier + "/" + old + ".sha256").catch(() => {});
    }
  }
  console.log("Saved and verified: " + tiers.join(", "));
} else if (command === "list") {
  for (const tier of Object.keys(KEEP)) for (const name of await names(tier)) console.log(tier + "/" + name);
} else if (command === "pull" && a && b) {
  const data = await download(a);
  if (sha(data) !== (await download(a + ".sha256")).toString().trim()) throw new Error("Checksum mismatch: do not use this archive");
  writeFileSync(b, data, { mode: 0o600 });
  console.log("Downloaded and verified.");
} else { console.error("usage: koofr-backup.mjs push|list|pull"); process.exit(1); }
