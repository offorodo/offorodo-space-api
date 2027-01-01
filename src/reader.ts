import { currentSession, requireMutation, id as newId, json, type Env } from "./index";

const reply = (data: unknown, status = 200) => json({ data }, status);
const fail = (status: number) => json({ error: { code: "reader_error", message: "Request failed." } }, status);
const COLS = "id,note_id,kind,start,quote,note,created_at";
const LIVE_NOTE = "SELECT f.id FROM files f JOIN vaults v ON v.id=f.vault_id WHERE f.id=? AND v.user_id=? AND v.deleted_at IS NULL AND f.deleted_at IS NULL AND f.kind='file' AND lower(f.name) LIKE '%.md'";

/** Private reading marks on the owner's notes. There is no public form of these. */
export async function readerRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  const list = url.pathname.match(/^\/api\/v1\/notes\/([\w-]+)\/marks$/);
  const one = url.pathname.match(/^\/api\/v1\/marks\/([\w-]+)$/);
  if (!list && !one) return null;
  const read = request.method === "GET";
  let userId: string, guest = false;
  if (read) {
    const session = await currentSession(request, env);
    if (!session) return fail(401);
    userId = session.user_id;
    guest = !!session.guest;
  } else {
    const checked = await requireMutation(request, env);
    if (checked.response) return checked.response;
    userId = checked.session.user_id;
  }
  const body = (read || request.method === "DELETE" ? {} : await request.json().catch(() => ({}))) as Record<string, unknown>;
  const text = (value: unknown, max: number) => typeof value === "string" ? value.slice(0, max) : "";

  if (list) {
    const noteId = list[1]!;
    if (!await env.DB.prepare(LIVE_NOTE).bind(noteId, userId).first()) return fail(404);
    // Marks quote the note, so a locked note shows a guest none.
    if (read && guest && await env.DB.prepare("SELECT 1 AS locked FROM files WHERE id=? AND note_lock_hash<>''").bind(noteId).first()) return reply([]);
    if (read) return reply((await env.DB.prepare(`SELECT ${COLS} FROM reader_marks WHERE note_id=? AND user_id=? ORDER BY start LIMIT 500`).bind(noteId, userId).all()).results);
    if (request.method !== "POST") return fail(405);
    const { kind, start } = body;
    const quote = text(body.quote, 1000);
    if ((kind !== "highlight" && kind !== "place") || !Number.isInteger(start) || (start as number) < 0 || !quote.trim()) return fail(400);
    // A note has one saved place; saving again moves it.
    if (kind === "place") await env.DB.prepare("DELETE FROM reader_marks WHERE note_id=? AND user_id=? AND kind='place'").bind(noteId, userId).run();
    const mark = { id: newId("mrk"), note_id: noteId, kind, start: start as number, quote, note: text(body.note, 2000), created_at: new Date().toISOString() };
    await env.DB.prepare("INSERT INTO reader_marks (id,user_id,note_id,kind,start,quote,note,created_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(mark.id, userId, noteId, mark.kind, mark.start, mark.quote, mark.note, mark.created_at).run();
    return reply(mark, 201);
  }

  const markId = one![1]!;
  if (request.method === "PATCH") {
    if (typeof body.note !== "string") return fail(400);
    const result = await env.DB.prepare("UPDATE reader_marks SET note=? WHERE id=? AND user_id=?").bind(text(body.note, 2000), markId, userId).run();
    return result.meta.changes ? reply({ id: markId }) : fail(404);
  }
  if (request.method !== "DELETE") return fail(405);
  const result = await env.DB.prepare("DELETE FROM reader_marks WHERE id=? AND user_id=?").bind(markId, userId).run();
  return result.meta.changes ? reply({ id: markId }) : fail(404);
}
