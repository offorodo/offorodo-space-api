#!/usr/bin/env node
// Locked out with no recovery code: writes SQL that sets a new owner password. Needs the Worker's PASSWORD_PEPPER.
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";

function secret(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    stdin.setRawMode?.(true);
    stdin.resume();
    let value = "";
    const onData = (chunk) => {
      for (const c of chunk.toString()) {
        if (c === "\r" || c === "\n") {
          stdin.off("data", onData);
          stdin.setRawMode?.(false);
          stdin.pause();
          process.stdout.write("\n");
          return resolve(value);
        }
        if (c === "\u0003") process.exit(130);
        value = c === "\u007f" || c === "\b" ? value.slice(0, -1) : value + c;
      }
    };
    stdin.on("data", onData);
  });
}

const pepper = process.env.PASSWORD_PEPPER ?? "";
if (pepper.length < 32) throw new Error("Set PASSWORD_PEPPER to the same secret configured on the Worker (at least 32 characters).");
const password = await secret("New owner password (minimum 14 characters): ");
if (password.length < 14) throw new Error("Password must be at least 14 characters.");
if (await secret("Repeat it: ") !== password) throw new Error("The passwords do not match.");
const salt = randomBytes(16).toString("base64url");
const derived = pbkdf2Sync(password + "\\0" + pepper, Buffer.from(salt, "base64url"), 100000, 32, "sha256").toString("base64url");
await writeFile("reset-owner-password.sql", `UPDATE users SET password_hash='pbkdf2_sha256$100000$${salt}$${derived}', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE role='owner';
UPDATE sessions SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE revoked_at IS NULL;
DELETE FROM login_attempts;
DELETE FROM guest_sessions;
UPDATE guest_passes SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE revoked_at IS NULL;
`, { mode: 0o600 });
console.log("Created reset-owner-password.sql. Apply it, then delete it:");
console.log("  npx wrangler d1 execute offorodo-space-db --remote --file=reset-owner-password.sql");
