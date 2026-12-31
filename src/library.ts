import { currentSession, requireMutation, json, type Env } from "./index";

const reply = (data: unknown, status = 200) => json({ data }, status);
const fail = (status: number) => json({ error: { code: "library_error", message: "Request failed." } }, status);
const COLS = "id,pathname,name,mime,size,description,favorite,published,created_at,deleted_at,section,show_from";

export async function libraryRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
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
      .bind(fileId, userId, body.pathname, String(body.name).slice(0, 200), /^[\w.+-]{1,100}\/[\w.+-]{1,100}$/.test(body.mime) ? body.mime : "application/octet-stream", body.size, new Date().toISOString()).run();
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
    else await env.DB.prepare("DELETE FROM library_files WHERE id=?").bind(id).run();
    return reply({ purge: row.deleted_at ? row.pathname : null });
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
