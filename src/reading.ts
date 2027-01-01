/** Private reading library on top of bookmarks. Owner only; there is no public form. */
import { currentSession, requireMutation, id as newId, json, error, sha256, type Env } from "./index";
import { readingHistory, readingStats } from "./stats";
import { hit } from "./security";
import { extractArticle, ExtractError, publicUrl } from "./extract";
import { deleteBlobs, newPathname, purgeBlobs, putArticle, readArticle, StorageError } from "./blob";

export const MAX_CONTENT_BYTES = 2_000_000;
const DEFAULT_LIMIT_BYTES = 500_000_000;
const D1_FREE_BYTES = 500_000_000;
const EXTRACTIONS_PER_MINUTE = 20;
const COLORS = ["yellow", "green", "blue", "pink"];
const ARTICLE_COLS = "status,attempts,error_code,error_message,source_url,title,author,site_name,excerpt,language,word_count,content_format,content_bytes,content_sha256,extracted_at,updated_at";
const HIGHLIGHT_COLS = "id,bookmark_id,quote,start_offset,end_offset,color,content_sha256,created_at,updated_at";
const ANNOTATION_COLS = "id,bookmark_id,highlight_id,body,created_at,updated_at";

const reply = (data: unknown, status = 200) => json({ data }, status);
const invalid = (message: string) => error("validation_failed", message, 422);
const missing = () => error("not_found", "Not found.", 404);
const badMethod = () => error("method_not_allowed", "Method not allowed.", 405);
const now = () => new Date().toISOString();
const str = (v: unknown, max: number) => typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
const int = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 ? v as number : null;

type Body = Record<string, unknown>;
type ExtractedArticle = Body & { content: string; format: string; title?: string | null; author?: string | null; site_name?: string | null; excerpt?: string | null; language?: string | null; word_count?: number | null; cover_url?: string | null };
/** JSON escaping can grow a body well past its content, hence the wider raw cap. */
async function readBody(request: Request): Promise<Body | Response> {
  const cap = MAX_CONTENT_BYTES * 2;
  const tooLarge = () => error("content_too_large", "The request is too large.", 413);
  if (Number(request.headers.get("Content-Length") ?? 0) > cap) return tooLarge();
  const raw = await request.text();
  if (raw.length > cap) return tooLarge();
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Body;
  } catch { /* reported below */ }
  return invalid("A JSON object is required.");
}

export async function readingUsage(env: Env, userId: string) {
  const row = await env.DB.prepare(`SELECT COALESCE(SUM(content_bytes),0) AS used, COUNT(blob_pathname) AS stored,
    COALESCE(SUM(status='pending'),0) AS pending, COALESCE(SUM(status='extracting'),0) AS extracting,
    COALESCE(SUM(status='failed'),0) AS failed FROM articles WHERE user_id=?`).bind(userId).first<{ used: number; stored: number; pending: number; extracting: number; failed: number }>();
  const result = await env.DB.prepare("SELECT COUNT(*) AS waiting, COALESCE(SUM(attempts>0),0) AS failing FROM blob_deletions").all<Record<string, number>>();
  const queue = result.results[0];
  // D1 reports the database size with every query; absent in some local runtimes.
  const database = (result.meta as { size_after?: number } | undefined)?.size_after ?? null;
  const limit = Number(env.ARTICLE_STORAGE_LIMIT_BYTES) || DEFAULT_LIMIT_BYTES;
  return { ...row!, limit, configured: Boolean(env.BLOB_READ_WRITE_TOKEN), deletions_waiting: queue!.waiting, deletions_failing: queue!.failing, database_used: database, database_limit: D1_FREE_BYTES };
}

async function saveContent(env: Env, userId: string, bookmark: { id: string; url: string }, body: Body) {
  const content = typeof body.content === "string" ? body.content : "";
  const format = String(body.format ?? "html");
  if (!content.trim()) return invalid("Article content is required.");
  if (!["html", "text", "markdown"].includes(format)) return invalid("Format must be html, text or markdown.");
  const bytes = new TextEncoder().encode(content).length;
  if (bytes > MAX_CONTENT_BYTES) return error("content_too_large", "The article is larger than 2 MB.", 413);
  const usage = await readingUsage(env, userId);
  const current = await env.DB.prepare("SELECT content_bytes, content_sha256, blob_pathname, error_code FROM articles WHERE bookmark_id=?").bind(bookmark.id)
    .first<{ content_bytes: number; content_sha256: string | null; blob_pathname: string | null; error_code: string | null }>();
  if (usage.used - (current?.content_bytes ?? 0) + bytes > usage.limit) return error("storage_full", "The article storage limit is reached.", 507);

  const hash = await sha256(content);
  const at = now();
  const meta = [str(body.title, 300), str(body.author, 200), str(body.site_name, 200), str(body.excerpt, 1000), str(body.language, 35), int(body.word_count)];
  const unchanged = current?.blob_pathname && current.content_sha256 === hash && current.error_code !== "content_missing";
  const pathname = unchanged ? current.blob_pathname! : newPathname(bookmark.id);
  await env.DB.prepare("INSERT OR IGNORE INTO articles (bookmark_id,user_id) VALUES (?,?)").bind(bookmark.id, userId).run();
  if (!unchanged) {
    // Queued before the upload, so a crash in between cannot leave an untracked file.
    await env.DB.prepare("INSERT INTO blob_deletions (pathname,delete_after) VALUES (?,?)")
      .bind(pathname, new Date(Date.now() + 3600_000).toISOString()).run();
    try { await putArticle(env, pathname, content); }
    catch (e) {
      // A failed refresh keeps the article that was already readable.
      await env.DB.prepare(`UPDATE articles SET status=CASE WHEN blob_pathname IS NULL THEN 'failed' ELSE 'ready' END,
        error_code=?, error_message='The article could not be stored.', updated_at=? WHERE bookmark_id=?`)
        .bind((e as StorageError).code ?? "storage_unavailable", at, bookmark.id).run();
      throw e;
    }
  }
  const [saved] = await env.DB.batch([
    env.DB.prepare(`UPDATE articles SET status='ready', error_code=NULL, error_message=NULL, source_url=?, title=?, author=?, site_name=?,
      excerpt=?, language=?, word_count=?, blob_pathname=?, content_format=?, content_bytes=?, content_sha256=?, extracted_at=?, updated_at=?
      WHERE bookmark_id=?`).bind(bookmark.url, ...meta, pathname, format, bytes, hash, at, at, bookmark.id),
    env.DB.prepare("DELETE FROM blob_deletions WHERE pathname=? AND EXISTS (SELECT 1 FROM articles WHERE blob_pathname=?)").bind(pathname, pathname),
  ]);
  // The bookmark was removed during the upload: the queued entry cleans the file up.
  if (!saved!.meta.changes) return missing();
  return reply(await env.DB.prepare(`SELECT ${ARTICLE_COLS} FROM articles WHERE bookmark_id=?`).bind(bookmark.id).first());
}

/** Extracts with Instaparser when configured; local Readability remains a development/fallback path. */
async function parseWithInstaparser(apiKey: string, source: string): Promise<ExtractedArticle> {
  const url = publicUrl(source).href;
  let response: Response;
  try {
    response = await fetch("https://www.instaparser.com/api/1/article", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ url, output: "markdown", use_cache: true }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new ExtractError("parser_unavailable", "Instaparser could not be reached. Try again.");
  }
  if (response.status === 401) throw new ExtractError("parser_auth", "The Instaparser API key is invalid.");
  if (response.status === 403) throw new ExtractError("parser_account", "The Instaparser account is unavailable. Check its billing status.");
  if (response.status === 409) throw new ExtractError("parser_credits", "The Instaparser monthly free credits have been used.");
  if (response.status === 429) throw new ExtractError("parser_rate_limited", "Instaparser is busy. Wait a moment and try again.");
  if (!response.ok) throw new ExtractError("parser_failed", "Instaparser could not extract this article.");
  let parsed: Record<string, unknown>;
  try { parsed = await response.json() as Record<string, unknown>; }
  catch { throw new ExtractError("parser_invalid_response", "Instaparser returned an unreadable response."); }
  const markdown = typeof parsed.markdown === "string" ? parsed.markdown.trim() : "";
  const html = typeof parsed.html === "string" ? parsed.html.trim()
    : typeof parsed.content === "string" ? parsed.content.trim() : "";
  const content = markdown || html;
  const plain = content.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/[#>*_()[\]-]/g, " ").trim();
  if (!content || plain.split(/\s+/).filter(Boolean).length < 20)
    throw new ExtractError("no_content", "Instaparser did not find a readable article.");
  const images = Array.isArray(parsed.images) ? parsed.images.filter((v): v is string => typeof v === "string" && /^https:\/\//i.test(v)) : [];
  const thumbnail = typeof parsed.thumbnail === "string" && /^https:\/\//i.test(parsed.thumbnail) ? parsed.thumbnail : null;
  const wordCount = Number.isInteger(parsed.words) ? parsed.words as number
    : Number.isInteger(parsed.word_count) ? parsed.word_count as number : plain.split(/\s+/).filter(Boolean).length;
  return {
    content, format: markdown ? "markdown" : "html",
    title: typeof parsed.title === "string" ? parsed.title : "",
    author: typeof parsed.author === "string" ? parsed.author : "",
    site_name: typeof parsed.site_name === "string" ? parsed.site_name : (typeof parsed.domain === "string" ? parsed.domain : ""),
    excerpt: typeof parsed.description === "string" ? parsed.description : (typeof parsed.excerpt === "string" ? parsed.excerpt : ""),
    language: typeof parsed.language === "string" ? parsed.language : "",
    word_count: wordCount,
    cover_url: thumbnail || images[0] || null,
  };
}

/** Downloads and stores the article behind a Reading entry. A failure keeps any older copy. */
async function fetchArticle(env: Env, userId: string, bookmark: { id: string; url: string }): Promise<Response> {
  const one = <T = Record<string, unknown>>(sql: string, ...values: unknown[]) => env.DB.prepare(sql).bind(...values).first<T>();
  const run = async (sql: string, ...values: unknown[]) => (await env.DB.prepare(sql).bind(...values).run()).meta.changes;
    if (await hit(env, `extract:${userId}`, 60_000) > EXTRACTIONS_PER_MINUTE) return error("rate_limited", "Too many articles at once. Wait a minute and try again.", 429, { "retry-after": "60" });
    // One run at a time; a run that died is retryable after a minute.
    const stale = new Date(Date.now() - 60_000).toISOString();
    await run("INSERT OR IGNORE INTO articles (bookmark_id,user_id) VALUES (?,?)", bookmark.id, userId);
    if (!await run("UPDATE articles SET status='extracting', attempts=attempts+1, updated_at=? WHERE bookmark_id=? AND (status<>'extracting' OR updated_at<?)", now(), bookmark.id, stale))
      return error("extraction_running", "This article is already being fetched.", 409);
    // A failure keeps any older copy readable.
    const failed = (code: string, message: string) => run(`UPDATE articles SET status=CASE WHEN blob_pathname IS NULL THEN 'failed' ELSE 'ready' END,
      error_code=?, error_message=?, updated_at=? WHERE bookmark_id=?`, code, message, now(), bookmark.id);
    try {
      // The same link saved twice reuses the stored copy on first open instead of fetching again.
      const twin = await one<{ blob_pathname: string; title: string; author: string; site_name: string; excerpt: string; language: string; word_count: number; content_format: string }>(
        `SELECT a.blob_pathname,a.title,a.author,a.site_name,a.excerpt,a.language,a.word_count,a.content_format FROM articles a JOIN bookmarks b ON b.id=a.bookmark_id
         WHERE a.user_id=? AND b.url=? AND b.id<>? AND b.deleted_at IS NULL AND a.blob_pathname IS NOT NULL AND a.content_format IN ('html','markdown')
         AND NOT EXISTS (SELECT 1 FROM articles WHERE bookmark_id=? AND blob_pathname IS NOT NULL) LIMIT 1`, userId, bookmark.url, bookmark.id, bookmark.id);
      const found: ExtractedArticle = twin ? { ...twin, format: twin.content_format, content: await readArticle(env, twin.blob_pathname) } : env.INSTAPARSER_API_KEY
        ? await parseWithInstaparser(env.INSTAPARSER_API_KEY, bookmark.url)
        : await extractArticle(bookmark.url);
      const saved = await saveContent(env, userId, bookmark, found);
      if (!saved.ok) await failed("not_stored", "The article could not be stored.");
      else {
        await run("UPDATE articles SET cover_url=? WHERE bookmark_id=?", (typeof found.cover_url === "string" ? found.cover_url : null) ?? (found.content.match(/<img src="([^"]+)"/)?.[1]?.replace(/&amp;/g, "&") ?? found.content.match(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/)?.[1] ?? null), bookmark.id);
        if (typeof found.title === "string" && found.title.trim()) await run("UPDATE bookmarks SET title=? WHERE id=? AND title=?", found.title.slice(0, 200), bookmark.id, bookmark.url.slice(0, 200));
      }
      return saved;
    } catch (e) {
      const known = e instanceof ExtractError;
      const code = known ? e.code : (e as StorageError).code ?? "fetch_failed";
      const message = known ? e.message : "The page could not be fetched or stored. Try again.";
      await failed(code, message);
      return error(code, message, 422);
    }
}

/** Saves a page to Reading, optionally highlighting the passage the owner had selected. */
async function saveToReading(env: Env, userId: string, body: Body, guest: boolean): Promise<Response> {
  const url = str(body.url, 2000);
  if (!url || !/^https?:\/\//i.test(url) || !URL.canParse(url)) return invalid("Only web pages can be saved.");
  const first = <T>(sql: string, ...values: unknown[]) => env.DB.prepare(sql).bind(...values).first<T>();
  const found = await first<{ id: string }>("SELECT id FROM bookmarks WHERE user_id=? AND kind='reading' AND url=? AND deleted_at IS NULL", userId, url);
  const id = found?.id ?? newId("rd");
  // A guest can add a new entry but never touch one that is already there.
  if (found && guest) return reply({ id, created: false, highlight_id: null, article: true });
  if (!found) {
    await env.DB.prepare("INSERT INTO bookmarks (id,user_id,title,url,kind,created_at,updated_at) VALUES (?,?,?,?,'reading',?,?)")
      .bind(id, userId, str(body.title, 200) ?? url.slice(0, 200), url, now(), now()).run();
  }
  let article = Boolean(await first("SELECT 1 FROM articles WHERE bookmark_id=? AND blob_pathname IS NOT NULL", id));
  if (!article) article = (await fetchArticle(env, userId, { id, url })).ok;

  // The highlight is kept even if the article could not be fetched; the reader can retry.
  const quote = guest ? null : str(body.quote, 5000);
  let highlight: string | null = null;
  const prefix = typeof body.prefix === "string" ? body.prefix.slice(-60) : "";
  if (quote && !await first("SELECT 1 FROM highlights WHERE bookmark_id=? AND quote=? AND prefix=?", id, quote, prefix)) {
    const stored = await first<{ content_sha256: string | null }>("SELECT content_sha256 FROM articles WHERE bookmark_id=?", id);
    highlight = newId("hlt");
    await env.DB.prepare("INSERT INTO highlights (id,user_id,bookmark_id,quote,start_offset,end_offset,color,content_sha256,created_at,updated_at,prefix,suffix) VALUES (?,?,?,?,0,?,'yellow',?,?,?,?,?)")
      .bind(highlight, userId, id, quote, quote.length, stored?.content_sha256 ?? null, now(), now(), prefix, typeof body.suffix === "string" ? body.suffix.slice(0, 60) : "").run();
  }
  return reply({ id, created: !found, highlight_id: highlight, article }, found ? 200 : 201);
}

async function route(request: Request, env: Env, userId: string, parts: string[], guest: boolean): Promise<Response> {
  const method = request.method;
  const [area, requestedId, sub] = parts;
  let itemId = requestedId;
  let body: Body = {};
  if (method === "POST" || method === "PATCH") {
    const read = await readBody(request);
    if (read instanceof Response) return read;
    body = read;
  }
  const all = async (sql: string, ...values: unknown[]) => (await env.DB.prepare(sql).bind(...values).all()).results;
  const one = <T = Record<string, unknown>>(sql: string, ...values: unknown[]) => env.DB.prepare(sql).bind(...values).first<T>();
  const run = async (sql: string, ...values: unknown[]) => (await env.DB.prepare(sql).bind(...values).run()).meta.changes;
  const done = (changes: number) => changes ? reply({ id: itemId }) : missing();

  if (area === "stats" && !itemId) return method === "GET" ? reply(await readingStats(env, userId, Number(new URL(request.url).searchParams.get("offset")))) : badMethod();
  if (area === "history" && !itemId) return method === "GET" ? reply(await readingHistory(env, userId, new URL(request.url).searchParams.get("before"))) : badMethod();
  if (area === "usage" && !itemId) return method === "GET" ? reply(await readingUsage(env, userId)) : badMethod();
  if (area === "save" && !itemId) return method === "POST" ? saveToReading(env, userId, body, guest) : badMethod();
  if ((area === "library" || area === "marks") && !itemId) {
    if (method !== "GET") return badMethod();
    if (area === "library") return reply(await all(`SELECT b.id,b.title,b.url,b.description,b.tags_json,b.folder_id,b.liked_at,b.archived_at,b.created_at,
      a.author,a.cover_url,a.excerpt,a.word_count,a.status AS article_status,a.error_message AS article_error,p.progress,p.finished_at,p.updated_at AS read_at
      FROM bookmarks b LEFT JOIN articles a ON a.bookmark_id=b.id LEFT JOIN reading_progress p ON p.bookmark_id=b.id
      WHERE b.user_id=? AND b.kind='reading' AND b.deleted_at IS NULL ORDER BY b.created_at DESC LIMIT 5000`, userId));
    const only = new URL(request.url).searchParams.get("bookmark");
    return reply(await all(`SELECT h.id,h.bookmark_id,h.quote,h.color,h.start_offset,h.prefix,h.suffix,h.created_at,
      n.id AS note_id,n.body AS note,b.title,b.url,a.author
      FROM highlights h JOIN bookmarks b ON b.id=h.bookmark_id AND b.kind='reading' AND b.deleted_at IS NULL LEFT JOIN articles a ON a.bookmark_id=b.id
      LEFT JOIN annotations n ON n.id=(SELECT id FROM annotations WHERE highlight_id=h.id ORDER BY created_at LIMIT 1)
      WHERE h.user_id=?${only ? " AND h.bookmark_id=?" : ""} ORDER BY h.bookmark_id,h.start_offset LIMIT 5000`, ...(only ? [userId, only] : [userId])));
  }
  if (area === "tags" && !itemId) {
    if (method !== "GET") return badMethod();
    return reply(await all(`SELECT t.id, t.name, COUNT(b.id) AS bookmarks FROM tags t
      JOIN bookmark_tags bt ON bt.tag_id=t.id JOIN bookmarks b ON b.id=bt.bookmark_id AND b.kind='reading' AND b.deleted_at IS NULL
      WHERE t.user_id=? GROUP BY t.id ORDER BY t.name`, userId));
  }

  if (area === "folders" && !sub) {
    const name = str(body.name, 80);
    const taken = () => error("conflict", "A folder with that name already exists.", 409);
    if (!itemId) {
      if (method === "GET") return reply(await all("SELECT id,name,sort_order,created_at,updated_at FROM folders WHERE user_id=? ORDER BY sort_order,name", userId));
      if (method !== "POST") return badMethod();
      if (!name) return invalid("A folder name is required.");
      const folder = { id: newId("fld"), name, sort_order: int(body.sort_order) ?? 0, created_at: now(), updated_at: now() };
      const added = await run("INSERT OR IGNORE INTO folders (id,user_id,name,sort_order,created_at,updated_at) VALUES (?,?,?,?,?,?)", folder.id, userId, name, folder.sort_order, folder.created_at, folder.updated_at);
      return added ? reply(folder, 201) : taken();
    }
    if (method === "DELETE") return done(await run("DELETE FROM folders WHERE id=? AND user_id=?", itemId, userId));
    if (method !== "PATCH") return badMethod();
    if (!await one("SELECT 1 FROM folders WHERE id=? AND user_id=?", itemId, userId)) return missing();
    if (name && await one("SELECT 1 FROM folders WHERE user_id=? AND name=? AND id<>?", userId, name, itemId)) return taken();
    return done(await run("UPDATE folders SET name=COALESCE(?,name), sort_order=COALESCE(?,sort_order), updated_at=? WHERE id=? AND user_id=?", name, int(body.sort_order), now(), itemId, userId));
  }

  // Items addressed by their own id are reachable only while their bookmark is not in Trash.
  const LIVE = "bookmark_id IN (SELECT id FROM bookmarks WHERE user_id=? AND deleted_at IS NULL)";

  if (area === "sessions" && itemId && !sub) {
    if (method !== "PATCH") return badMethod();
    const seconds = int(body.active_seconds);
    if (seconds === null && body.ended !== true) return invalid("Send active_seconds or ended.");
    // Time only goes up, so a late or repeated heartbeat cannot undo reading. It also
    // cannot exceed the time since the session began (plus a minute of slack).
    return done(await run(`UPDATE reading_sessions SET active_seconds=MAX(active_seconds,MIN(?,CAST((julianday('now')-julianday(started_at))*86400 AS INTEGER)+60)), ended_at=COALESCE(ended_at,?) WHERE id=? AND ${LIVE}`,
      Math.min(seconds ?? 0, 86_400), body.ended === true ? now() : null, itemId, userId));
  }
  if (area === "highlights" && itemId && !sub) {
    if (method === "DELETE") return done(await run(`DELETE FROM highlights WHERE id=? AND ${LIVE}`, itemId, userId));
    if (method !== "PATCH") return badMethod();
    if (!COLORS.includes(String(body.color))) return invalid("Unknown highlight colour.");
    return done(await run(`UPDATE highlights SET color=?, updated_at=? WHERE id=? AND ${LIVE}`, body.color, now(), itemId, userId));
  }
  if (area === "annotations" && itemId && !sub) {
    if (method === "DELETE") return done(await run(`DELETE FROM annotations WHERE id=? AND ${LIVE}`, itemId, userId));
    if (method !== "PATCH") return badMethod();
    const text = str(body.body, 10_000);
    if (!text) return invalid("The annotation is empty.");
    return done(await run(`UPDATE annotations SET body=?, updated_at=? WHERE id=? AND ${LIVE}`, text, now(), itemId, userId));
  }

  if (area !== "bookmarks" || !itemId) return missing();
  const entry = (id: string) => one<{ id: string; url: string; folder_id: string | null }>(
    "SELECT id,url,folder_id FROM bookmarks WHERE id=? AND user_id=? AND kind='reading' AND deleted_at IS NULL", id, userId);
  let bookmark = await entry(itemId);
  // Links made before the split carry the old id. Reading only: changes need the Reading id.
  if (!bookmark && method === "GET" && !sub) bookmark = await entry(`rd_${itemId}`);
  if (!bookmark) return missing();
  itemId = bookmark.id;

  if (!sub) {
    // Soft delete, so the entry can be restored from Trash. Bookmarks are never touched.
    if (method === "DELETE") return done(await run("UPDATE bookmarks SET deleted_at=?, updated_at=? WHERE id=?", now(), now(), itemId));
    if (method === "PATCH" && "tags" in body) {
      const tags = body.tags;
      if (!Array.isArray(tags) || tags.length > 50 || !tags.every((t) => typeof t === "string" && t.trim() && t.length <= 60)) return invalid("Send up to 50 short tags.");
      await run("UPDATE bookmarks SET tags_json=?, updated_at=? WHERE id=?", JSON.stringify(tags), now(), itemId);
      return reply({ id: itemId });
    }
    if (method === "PATCH" && ("liked" in body || "archived" in body)) {
      for (const [key, column] of [["liked", "liked_at"], ["archived", "archived_at"]] as const) {
        if (typeof body[key] === "boolean") await run(`UPDATE bookmarks SET ${column}=? WHERE id=?`, body[key] ? now() : null, itemId);
      }
      return reply({ id: itemId });
    }
    if (method === "PATCH") {
      const folder = body.folder_id;
      if (folder !== null && !(typeof folder === "string" && await one("SELECT 1 FROM folders WHERE id=? AND user_id=?", folder, userId))) return invalid("Choose an existing folder or null.");
      await run("UPDATE bookmarks SET folder_id=?, updated_at=? WHERE id=?", folder, now(), itemId);
      return reply({ id: itemId, folder_id: folder });
    }
    if (method !== "GET") return badMethod();
    return reply({
      bookmark_id: itemId, folder_id: bookmark.folder_id,
      bookmark: await one("SELECT title,url,liked_at,archived_at FROM bookmarks WHERE id=?", itemId),
      article: await one(`SELECT ${ARTICLE_COLS} FROM articles WHERE bookmark_id=?`, itemId),
      progress: await one("SELECT progress,position,finished_at,updated_at FROM reading_progress WHERE bookmark_id=?", itemId),
    });
  }

  if (sub === "extract") return method === "POST" ? fetchArticle(env, userId, bookmark) : badMethod();

  if (sub === "content") {
    if (method === "POST") return saveContent(env, userId, bookmark, body);
    if (method === "DELETE") {
      // The update trigger queues the old file.
      const changes = await run(`UPDATE articles SET status='pending', blob_pathname=NULL, content_format=NULL, content_bytes=0,
        content_sha256=NULL, extracted_at=NULL, updated_at=? WHERE bookmark_id=?`, now(), itemId);
      if (!changes) return missing();
      await purgeBlobs(env).catch(() => 0);
      return reply({ id: itemId });
    }
    if (method !== "GET") return badMethod();
    const article = await one<{ blob_pathname: string | null; content_format: string; content_sha256: string; error_code: string | null }>(
      "SELECT blob_pathname,content_format,content_sha256,error_code FROM articles WHERE bookmark_id=?", itemId);
    if (!article?.blob_pathname) return missing();
    // The browser revalidates every time (session checked above); an unchanged body costs no Blob download.
    const cache = { etag: `"${article.content_sha256}"`, "cache-control": "private, no-cache" };
    if (article.error_code !== "content_missing" && request.headers.get("If-None-Match")?.includes(cache.etag)) return new Response(null, { status: 304, headers: cache });
    try {
      return json({ data: { format: article.content_format, sha256: article.content_sha256, content: await readArticle(env, article.blob_pathname) } }, 200, cache);
    } catch (e) {
      // D1 says there is a file and Blob says there is not: record it so it can be extracted again.
      if (e instanceof StorageError && e.code === "content_missing") {
        await run("UPDATE articles SET status='failed', error_code='content_missing', error_message='The stored article is missing.', updated_at=? WHERE bookmark_id=? AND blob_pathname=?", now(), itemId, article.blob_pathname);
      }
      throw e;
    }
  }

  if (sub === "extraction") {
    if (method !== "PATCH") return badMethod();
    const status = String(body.status);
    // 'ready' is only ever set by storing content.
    if (!["pending", "extracting", "failed"].includes(status)) return invalid("Status must be pending, extracting or failed.");
    const failed = status === "failed";
    await run("INSERT OR IGNORE INTO articles (bookmark_id,user_id) VALUES (?,?)", itemId, userId);
    await run("UPDATE articles SET status=?, attempts=attempts+?, error_code=?, error_message=?, updated_at=? WHERE bookmark_id=?",
      status, status === "extracting" ? 1 : 0, failed ? str(body.error_code, 60) ?? "extraction_failed" : null, failed ? str(body.error_message, 500) : null, now(), itemId);
    return reply(await one(`SELECT ${ARTICLE_COLS} FROM articles WHERE bookmark_id=?`, itemId));
  }

  if (sub === "progress") {
    if (method !== "PATCH") return badMethod();
    const progress = body.progress;
    if (typeof progress !== "number" || !(progress >= 0 && progress <= 1)) return invalid("Progress must be between 0 and 1.");
    await run(`INSERT INTO reading_progress (bookmark_id,user_id,progress,position,finished_at,updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(bookmark_id) DO UPDATE SET progress=excluded.progress, position=excluded.position,
      finished_at=COALESCE(reading_progress.finished_at,excluded.finished_at), updated_at=excluded.updated_at`,
      itemId, userId, progress, int(body.position) ?? 0, progress >= 0.98 ? now() : null, now());
    return reply(await one("SELECT progress,position,finished_at,updated_at FROM reading_progress WHERE bookmark_id=?", itemId));
  }

  if (sub === "sessions") {
    if (method === "GET") return reply(await all("SELECT id,started_at,ended_at,active_seconds FROM reading_sessions WHERE bookmark_id=? ORDER BY started_at DESC LIMIT 100", itemId));
    if (method !== "POST") return badMethod();
    const session = { id: newId("rds"), bookmark_id: itemId, started_at: now(), ended_at: null, active_seconds: 0 };
    await run("INSERT INTO reading_sessions (id,user_id,bookmark_id,started_at) VALUES (?,?,?,?)", session.id, userId, itemId, session.started_at);
    return reply(session, 201);
  }

  if (sub === "highlights") {
    if (method === "GET") return reply(await all(`SELECT ${HIGHLIGHT_COLS} FROM highlights WHERE bookmark_id=? ORDER BY start_offset LIMIT 500`, itemId));
    if (method !== "POST") return badMethod();
    const quote = str(body.quote, 5000), start = int(body.start_offset), end = int(body.end_offset);
    const color = String(body.color ?? "yellow");
    if (!quote || start === null || end === null || end < start || !COLORS.includes(color)) return invalid("Send quote, start_offset, end_offset and a known colour.");
    const article = await one<{ content_sha256: string | null }>("SELECT content_sha256 FROM articles WHERE bookmark_id=?", itemId);
    const mark = { id: newId("hlt"), bookmark_id: itemId, quote, start_offset: start, end_offset: end, color, content_sha256: article?.content_sha256 ?? null, created_at: now(), updated_at: now() };
    await run(`INSERT INTO highlights (id,user_id,bookmark_id,quote,start_offset,end_offset,color,content_sha256,created_at,updated_at,prefix,suffix) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      mark.id, userId, itemId, quote, start, end, color, mark.content_sha256, mark.created_at, mark.updated_at,
      typeof body.prefix === "string" ? body.prefix.slice(-60) : "", typeof body.suffix === "string" ? body.suffix.slice(0, 60) : "");
    return reply(mark, 201);
  }

  if (sub === "annotations") {
    if (method === "GET") return reply(await all(`SELECT ${ANNOTATION_COLS} FROM annotations WHERE bookmark_id=? ORDER BY created_at LIMIT 500`, itemId));
    if (method !== "POST") return badMethod();
    const text = str(body.body, 10_000);
    const highlight = body.highlight_id ?? null;
    if (!text) return invalid("The annotation is empty.");
    if (highlight !== null && !(typeof highlight === "string" && await one("SELECT 1 FROM highlights WHERE id=? AND bookmark_id=?", highlight, itemId))) return invalid("That highlight is not on this article.");
    const note = { id: newId("ann"), bookmark_id: itemId, highlight_id: highlight, body: text, created_at: now(), updated_at: now() };
    await run("INSERT INTO annotations (id,user_id,bookmark_id,highlight_id,body,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
      note.id, userId, itemId, highlight, text, note.created_at, note.updated_at);
    return reply(note, 201);
  }
  return missing();
}

export async function readingRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  const match = url.pathname.match(/^\/api\/v1\/reading\/([\w-]+)(?:\/([\w-]+))?(?:\/([\w-]+))?$/);
  if (!match) return null;
  let session;
  if (request.method === "GET") {
    session = await currentSession(request, env);
    if (!session) return error("unauthenticated", "Sign in to continue.", 401);
  } else {
    const checked = await requireMutation(request, env);
    if (checked.response) return checked.response;
    session = checked.session;
  }
  // Guests reach here only for the calls listed in guest.ts.
  if (session.role !== "owner" && !session.guest) return error("forbidden", "Only the owner can use the reading library.", 403);
  try {
    return await route(request, env, session.user_id, match.slice(1).filter(Boolean) as string[], !!session.guest);
  } catch (e) {
    if (!(e instanceof StorageError)) throw e;
    if (e.code === "content_missing") return error(e.code, "The stored article is missing.", 404);
    return error(e.code, e.code === "storage_not_configured" ? "Article storage is not configured." : "Article storage is unavailable. Try again.", 503);
  }
}
