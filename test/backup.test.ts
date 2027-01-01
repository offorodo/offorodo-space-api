import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const script = join(process.cwd(), "scripts", "backup.mjs");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function runVerify(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "offorodo-backup-test-"));
  try {
    const sql = "CREATE TABLE articles (blob_pathname TEXT, content_sha256 TEXT, content_bytes INTEGER);\\nCREATE TABLE library_files (pathname TEXT, size INTEGER, mime TEXT);\\n";
    mkdirSync(join(dir, "blobs"));
    writeFileSync(join(dir, "d1.sql"), sql);
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({
      created_at: "2027-01-01T00:00:00.000Z",
      sql_sha256: hash(sql),
      files: [],
      missing: [],
      ...manifest,
    }));
    return spawnSync(process.execPath, [script, "verify", dir], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("backup verification", () => {
  it("accepts a complete snapshot with a valid SQL checksum", () => {
    const result = runVerify({});
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("OK:");
  });

  it("rejects a snapshot when backup creation could not retrieve referenced objects", () => {
    const result = runVerify({ missing: ["articles/example/body"] });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("referenced object(s) were missing");
  });

  it("rejects a malformed manifest rather than treating it as complete", () => {
    const result = runVerify({ files: null });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Backup manifest is invalid");
  });
});
