import { currentSession, requireMutation, json, type Env } from "./index";
import { KOOFR, configured, ensureFolders, koofr } from "./koofr";

const reply = (data: unknown, status = 200) => json({ data }, status);
const fail = (status: number) => json({ error: { code: "library_error", message: "Request failed." } }, status);
const COLS = "id,pathname,name,mime,size,description,favorite,published,created_at,deleted_at,section,show_from";

const mimeOf = (value: unknown) => typeof value === "string" && /^[\w.+-]{1,100}\/[\w.+-]{1,100}$/.test(value) ? value : "application/octet-stream";
const INLINE = /^(image\/(png|jpeg|gif|webp|avif)|audio\/[\w.+-]+|video\/[\w.+-]+|application\/pdf|text\/(plain|markdown))$/;

/** One request carries the bytes to Koofr and records the row, so nothing is stored twice. */
async function upload(request: Request, env: Env, url: URL) {
  const checked = await requireMutation(request, env);
  if (checked.response) return checked.response;
  if (checked.session.guest) return fail(403);
  if (!configured(env)) return fail(503);
  const name = url.searchParams.get("name")?.trim().slice(0, 200);
  const size = Number(request.headers.get("content-length"));
  if (!name || !request.body || !Number.isInteger(size) || size <= 0) return fail(400);
  const fileId = crypto.randomUUID(), mime = mimeOf(url.searchParams.get("mime"));
  const pathname = `koofr/${fileId}${/\.[a-z0-9]{1,8}$/i.exec(name)?.[0].toLowerCase() ?? ""}`;
  await ensureFolders(env);
  const sent = await koofr(env, "PUT", pathname, { body: request.body, headers: { "content-type": mime } });
  if (!sent.ok) return fail(502);
  try {
    await env.DB.prepare("INSERT INTO library_files (id,user_id,pathname,name,mime,size,created_at) VALUES (?,?,?,?,?,?,?)")
      .bind(fileId, checked.session.user_id, pathname, name, mime, size, new Date().toISOString()).run();
  } catch (e) { await koofr(env, "DELETE", pathname); throw e; }
  return reply({ id: fileId }, 201);
}

/** Streams a Koofr file to a visitor (published) or to the signed-in owner or Library guest. */
async function content(request: Request, env: Env, url: URL, id: string) {
  const row = await env.DB.prepare(`SELECT ${COLS},user_id FROM library_files WHERE id=?`).bind(id).first<Record<string, any>>();
  if (!row || !KOOFR.test(row.pathname)) return fail(404);
  if (!(row.published && !row.deleted_at && (!row.show_from || row.show_from <= new Date().toISOString()))) {
    const session = await currentSession(request, env);
    const allowed = session && session.user_id === row.user_id && (!session.guest || (session.guest.sections.includes("library") && !row.deleted_at));
    if (!allowed) return fail(404);
  }
  if (!configured(env)) return fail(503);
  const range = request.headers.get("range");
  const found = await koofr(env, "GET", row.pathname, { headers: range ? { range } : {} });
  if (found.status !== 200 && found.status !== 206) return fail(found.status === 404 ? 404 : 502);
  const show = INLINE.test(row.mime) && !url.searchParams.has("download");
  const headers = new Headers({
    "content-type": show ? row.mime : "application/octet-stream",
    "content-disposition": `${show ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(row.name)}`,
    "cache-control": "private, no-cache", "x-content-type-options": "nosniff",
  });
  for (const h of ["content-length", "content-range", "accept-ranges"]) { const v = found.headers.get(h); if (v) headers.set(h, v); }
  return new Response(found.body, { status: found.status, headers });
}

/** Owner-only live storage summary; quota fields remain null when Koofr does not expose them. */
async function storageSummary(request: Request, env: Env) {
  const session = await currentSession(request, env);
  if (!session) return fail(401);
  if (session.guest || session.role !== "owner") return fail(403);
  const rows = await env.DB.prepare("SELECT CASE WHEN pathname LIKE 'koofr/%' THEN 'koofr' ELSE 'blob' END AS provider, COUNT(*) AS files, COALESCE(SUM(size),0) AS bytes FROM library_files WHERE user_id=? AND deleted_at IS NULL GROUP BY provider")
    .bind(session.user_id).all<{ provider: "koofr" | "blob"; files: number; bytes: number }>();
  const library = { koofr: { files: 0, bytes: 0 }, blob: { files: 0, bytes: 0 } };
  for (const row of rows.results) library[row.provider] = { files: Number(row.files), bytes: Number(row.bytes) };
  let connected = false;
  let quota: { used: number | null; available: number | null; total: number | null } | null = null;
  if (configured(env)) {
    try {
      const response = await fetch("https://app.koofr.net/dav/Koofr", {
        method: "PROPFIND",
        headers: { authorization: "Basic " + btoa(env.KOOFR_USER + ":" + env.KOOFR_APP_PASSWORD), depth: "0", "content-type": "application/xml; charset=utf-8" },
        body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:quota-used-bytes/><d:quota-available-bytes/></d:prop></d:propfind>',
      });
      connected = response.ok;
      if (response.ok) {
        const xml = await response.text();
        const read = (tag: string) => { const match = xml.match(new RegExp("<(?:[a-z0-9]+:)?" + tag + "(?:\\s[^>]*)?>([0-9]+)</", "i")); return match ? Number(match[1]) : null; };
        const used = read("quota-used-bytes"), available = read("quota-available-bytes");
        if (used !== null || available !== null) quota = { used, available, total: used !== null && available !== null ? used + available : null };
      }
    } catch { connected = false; }
  }
  return reply({ account: configured(env) ? env.KOOFR_USER : null, connected, quota, library, checked_at: new Date().toISOString() });
}

export async function libraryRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname === "/api/v1/library/storage" && request.method === "GET") return storageSummary(request, env);
  if (url.pathname === "/api/v1/library/koofr" && request.method === "POST") return upload(request, env, url);
  const bytes = url.pathname.match(/^\/api\/v1\/library\/([\w-]+)\/content$/);
  if (bytes) return request.method === "GET" ? content(request, env, url, bytes[1]) : fail(405);
  const match = url.pathname.match(/^\/api\/v1\/(public\/)?library(?:\/([\w-]+))?$/);
  if (!match) return null;
  const [, isPublic, id] = match;
  const read = request.method === "GET";
  if (isPublic) {
    if (!read) return fail(405);
    // A scheduled file stays private until its date.
    const sql = `SELECT ${COLS} FROM library_files WHERE published=1 AND deleted_at IS NULL AND (show_from IS NULL OR show_from<=?)`;
    const now = new Date().toISOString();
    // Storage paths stay out of public replies. Only the frontend server needs one, to fetch the bytes.
    if (!id) {
      const rows = await env.DB.prepare(`${sql} ORDER BY COALESCE(show_from,created_at) DESC`).bind(now).all<Record<string, unknown>>();
      return reply(rows.results.map(({ pathname: _, ...file }) => file));
    }
    const row = await env.DB.prepare(`${sql} AND id=?`).bind(now, id).first<Record<string, unknown>>();
    if (!row) return fail(404);
    // With FILE_KEY set on both sides, visitors cannot read a path by asking for one file either.
    if (env.FILE_KEY && request.headers.get("x-file-key") !== env.FILE_KEY) delete row.pathname;
    return reply(row);
  }
  let userId: string, guest = false;
  if (read) {
    const session = await currentSession(request, env);
    if (!session) return fail(401);
    guest = !!session.guest;
    userId = session.user_id as string;
  } else {
    const checked = await requireMutation(request, env);
    if (checked.response) return checked.response;
    userId = checked.session.user_id as string;
  }
  if (!id && read) {
    const rows = await env.DB.prepare(`SELECT ${COLS} FROM library_files WHERE user_id=?${guest ? " AND deleted_at IS NULL" : ""} ORDER BY created_at DESC`).bind(userId).all<Record<string, unknown>>();
    // Guests never see Trash, or where files are stored.
    return reply(guest ? rows.results.map(({ pathname: _, ...file }) => file) : rows.results);
  }
  const body = (read || request.method === "DELETE" ? {} : await request.json().catch(() => ({}))) as Record<string, any>;
  if (!id) {
    if (request.method !== "POST" || !/^library\/[^?#]+$/.test(body.pathname) || body.pathname.includes("..") || !body.name || !Number.isInteger(body.size)) return fail(400);
    const fileId = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO library_files (id,user_id,pathname,name,mime,size,created_at) VALUES (?,?,?,?,?,?,?)")
      // The type is echoed as a response header when the file is served, so only a plain type/subtype is kept.
      .bind(fileId, userId, body.pathname, String(body.name).slice(0, 200), mimeOf(body.mime), body.size, new Date().toISOString()).run();
    return reply({ id: fileId }, 201);
  }
  const row = await env.DB.prepare(`SELECT ${COLS} FROM library_files WHERE id=? AND user_id=?`).bind(id, userId).first<Record<string, any>>();
  if (!row) return fail(404);
  if (read) {
    if (guest) {
      if (row.deleted_at) return fail(404);
      // The frontend server needs the path to send the file; with FILE_KEY set, only it gets one.
      if (env.FILE_KEY && request.headers.get("x-file-key") !== env.FILE_KEY) delete row.pathname;
    }
    return reply(row);
  }
  if (request.method === "DELETE") {
    // First delete moves to Trash and unpublishes; the second removes the record.
    if (!row.deleted_at) await env.DB.prepare("UPDATE library_files SET deleted_at=?,published=0 WHERE id=?").bind(new Date().toISOString(), id).run();
    else {
      const remote = KOOFR.test(row.pathname);
      if (remote) {
        if (!configured(env)) return fail(503);
        // The record stays until Koofr confirms, so a failure can be retried.
        const gone = await koofr(env, "DELETE", row.pathname);
        if (!gone.ok && gone.status !== 404) return fail(502);
      }
      await env.DB.prepare("DELETE FROM library_files WHERE id=?").bind(id).run();
      return reply({ purge: remote ? null : row.pathname });
    }
    return reply({ purge: null });
  }
  if (request.method !== "PATCH") return fail(405);
  const deleted = body.restore === true ? null : row.deleted_at;
  let showFrom = row.show_from;
  if (body.show_from === null) showFrom = null;
  else if (body.show_from !== undefined) {
    const at = Date.parse(body.show_from);
    if (Number.isNaN(at)) return fail(400);
    showFrom = new Date(at).toISOString();
  }
  await env.DB.prepare("UPDATE library_files SET name=?,description=?,favorite=?,published=?,deleted_at=?,section=?,show_from=? WHERE id=?").bind(
    typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 200) : row.name,
    typeof body.description === "string" ? body.description.slice(0, 1000) : row.description,
    typeof body.favorite === "boolean" ? Number(body.favorite) : row.favorite,
    deleted ? 0 : typeof body.published === "boolean" ? Number(body.published) : row.published,
    deleted,
    ["auto", "photos", "files"].includes(body.section) ? body.section : row.section,
    showFrom, id).run();
  return reply({ id });
}
