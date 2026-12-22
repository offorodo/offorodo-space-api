#!/usr/bin/env node
import { createHash, pbkdf2Sync, randomBytes, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((resolve) => rl.question(q, resolve));
function secret(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    stdin.setRawMode?.(true);
    stdin.resume();
    let value = "";
    const onData = (chunk) => {
      const c = chunk.toString();
      if (c === "\r" || c === "\n") {
        stdin.off("data", onData);
        stdin.setRawMode?.(false);
        process.stdout.write("\n");
        resolve(value);
      } else if (c === "\u0003") process.exit(130);
      else if (c === "\u007f") value = value.slice(0, -1);
      else value += c;
    };
    stdin.on("data", onData);
  });
}
const quote = (s) => "'" + String(s).replaceAll("'", "''") + "'";
try {
  const username = (await ask("Owner username: ")).trim();
  rl.close();
  const password = await secret("Owner password (minimum 14 characters): ");
  const pepper = process.env.PASSWORD_PEPPER ?? "";
  if (pepper.length < 32) throw new Error("Set PASSWORD_PEPPER to the same random secret configured on the Worker (at least 32 characters).");
  if (!/^[a-zA-Z0-9._-]{3,64}$/.test(username)) throw new Error("Username must be 3-64 characters: letters, numbers, dot, underscore or dash.");
  if (password.length < 14) throw new Error("Password must be at least 14 characters.");
  const salt = randomBytes(16).toString("base64url");
  const derived = pbkdf2Sync(password + "\\\\0" + pepper, Buffer.from(salt, "base64url"), 100000, 32, "sha256").toString("base64url");
  const hash = `pbkdf2_sha256$100000$${salt}$${derived}`;
  const id = "usr_" + randomUUID().replaceAll("-", "");
  const email = `${username}@local.invalid`;
  const sql = `-- Apply only after reviewing the target D1 database.
INSERT INTO users (id,email,display_name,status,username,password_hash,role)
SELECT ${quote(id)},${quote(email)},${quote(username)},'active',${quote(username)},${quote(hash)},'owner'
WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'owner');
`;
  await writeFile("bootstrap-owner.sql", sql, { mode: 0o600 });
  const digest = createHash("sha256").update(sql).digest("hex");
  console.log("Created bootstrap-owner.sql (mode 0600).");
  console.log("SHA-256:", digest);
  console.log("Review the SQL, then apply it explicitly with wrangler d1 execute.");
} finally { rl.close(); }
