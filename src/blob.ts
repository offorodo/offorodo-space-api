/** The only code that talks to Vercel Blob. The token never leaves the Worker. */
import { del, get, put } from "@vercel/blob";
import type { Env } from "./index";

export class StorageError extends Error {
  constructor(public code: "storage_not_configured" | "storage_unavailable" | "content_missing") { super(code); }
}
const token = (env: Env) => {
  if (!env.BLOB_READ_WRITE_TOKEN) throw new StorageError("storage_not_configured");
  return env.BLOB_READ_WRITE_TOKEN;
};
/** Provider errors can carry paths or store ids, so only a code leaves this file. */
async function call<T>(action: string, work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (e) {
    if (e instanceof StorageError) throw e;
    console.error(`blob ${action} failed: ${e instanceof Error ? e.name : "unknown"}`);
    throw new StorageError("storage_unavailable");
  }
}

export const newPathname = (bookmarkId: string) => `articles/${bookmarkId}/${crypto.randomUUID()}.txt`;

export async function putArticle(env: Env, pathname: string, content: string): Promise<void> {
  const auth = token(env);
  // Always text/plain: extracted pages are untrusted and must never render as a document.
  await call("put", () => put(pathname, content, { access: "private", token: auth, addRandomSuffix: false, contentType: "text/plain; charset=utf-8" }));
}
export async function readArticle(env: Env, pathname: string): Promise<string> {
  const auth = token(env);
  return call("get", async () => {
    const found = await get(pathname, { access: "private", token: auth, useCache: false });
    if (!found?.stream) throw new StorageError("content_missing");
    return new Response(found.stream).text();
  });
}
export async function deleteBlobs(env: Env, pathnames: string[]): Promise<void> {
  const auth = token(env);
  await call("del", () => del(pathnames, { token: auth }));
}

/** Deletes queued blobs. Failures stay queued and back off, up to a day apart. */
export async function purgeBlobs(env: Env): Promise<number> {
  if (!env.BLOB_READ_WRITE_TOKEN) return 0;
  const due = (await env.DB.prepare("SELECT pathname, attempts FROM blob_deletions WHERE delete_after<=? ORDER BY delete_after LIMIT 20")
    .bind(new Date().toISOString()).all<{ pathname: string; attempts: number }>()).results;
  if (!due.length) return 0;
  // A path an article still points at is never deleted.
  const forget = "DELETE FROM blob_deletions WHERE pathname=?";
  const live = new Set((await env.DB.prepare(`SELECT blob_pathname AS p FROM articles WHERE blob_pathname IN (${due.map(() => "?").join(",")})`)
    .bind(...due.map((d) => d.pathname)).all<{ p: string }>()).results.map((r) => r.p));
  const gone = due.filter((d) => !live.has(d.pathname));
  try {
    if (gone.length) await deleteBlobs(env, gone.map((d) => d.pathname));
    await env.DB.batch(due.map((d) => env.DB.prepare(forget).bind(d.pathname)));
    return gone.length;
  } catch {
    await env.DB.batch(due.map((d) => env.DB.prepare("UPDATE blob_deletions SET attempts=attempts+1, last_error='delete_failed', delete_after=? WHERE pathname=?")
      .bind(new Date(Date.now() + Math.min(24 * 60, 2 ** Math.min(d.attempts, 11)) * 60_000).toISOString(), d.pathname)));
    return 0;
  }
}
