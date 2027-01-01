#!/usr/bin/env node
// Keeps backup archives in Koofr, apart from Library files. Needs KOOFR_USER and KOOFR_APP_PASSWORD.
//   node scripts/koofr-backup.mjs push <archive.tar.gz>
//   node scripts/koofr-backup.mjs list
//   node scripts/koofr-backup.mjs pull <daily|weekly|monthly>/<name> <to-file>
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const { KOOFR_USER: user, KOOFR_APP_PASSWORD: password } = process.env;
if (!user || !password) { console.error("Set KOOFR_USER and KOOFR_APP_PASSWORD."); process.exit(1); }
const ROOT = "https://app.koofr.net/dav/Koofr";
const KEEP = { daily: 7, weekly: 4, monthly: 6 };
const sha = (data) => createHash("sha256").update(data).digest("hex");
async function dav(method, path, { body, headers, ok = [] } = {}) {
  const res = await fetch(`${ROOT}/${path}`, { method, body, headers: { ...headers, authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}` } });
  if (!res.ok && !ok.includes(res.status)) throw new Error(`Koofr ${method} failed with ${res.status}`);
  return res;
}
async function names(tier) {
  const res = await dav("PROPFIND", `Offorodo/backups/${tier}`, { headers: { depth: "1" }, ok: [404] });
  return res.status === 404 ? [] : [...new Set((await res.text()).match(/offorodo-[\w-]+\.tar\.gz(?!\.sha256)/g) ?? [])].sort();
}
const download = async (path) => Buffer.from(await (await dav("GET", `Offorodo/backups/${path}`)).arrayBuffer());

const [command, a, b] = process.argv.slice(2);
if (command === "push") {
  const data = readFileSync(a), name = basename(a), now = new Date();
  const tiers = ["daily", ...(now.getUTCDay() === 0 ? ["weekly"] : []), ...(now.getUTCDate() === 1 ? ["monthly"] : [])];
  for (const folder of ["Offorodo", "Offorodo/backups", ...tiers.map((t) => `Offorodo/backups/${t}`)]) await dav("MKCOL", folder, { ok: [405] });
  for (const tier of tiers) {
    await dav("PUT", `Offorodo/backups/${tier}/${name}`, { body: data });
    await dav("PUT", `Offorodo/backups/${tier}/${name}.sha256`, { body: sha(data) });
    if (sha(await download(`${tier}/${name}`)) !== sha(data)) throw new Error("Uploaded archive does not match");
    // Older copies go only after the new one is proven good.
    for (const old of (await names(tier)).slice(0, -KEEP[tier])) for (const file of [old, `${old}.sha256`]) await dav("DELETE", `Offorodo/backups/${tier}/${file}`, { ok: [404] });
  }
  console.log(`Saved to ${tiers.join(", ")}.`);
} else if (command === "list") {
  for (const tier of Object.keys(KEEP)) for (const name of await names(tier)) console.log(`${tier}/${name}`);
} else if (command === "pull" && a && b) {
  const data = await download(a);
  if (sha(data) !== (await download(`${a}.sha256`)).toString().trim()) throw new Error("Checksum mismatch: do not use this archive");
  writeFileSync(b, data, { mode: 0o600 });
  console.log("Downloaded and verified.");
} else { console.error("usage: koofr-backup.mjs push|list|pull"); process.exit(1); }
