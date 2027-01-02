/** The owner's file manager: a live view of Offorodo/Drive in Koofr, which WebDAV clients see too. Koofr is the only record. */
import { currentSession, requireMutation, json, type Env } from "./index";
import { configured, ensureFolders } from "./koofr";
import { joinParts } from "./backup-broker";

const ROOT = "https://app.koofr.net/dav/Koofr/Offorodo";
export const PART_SIZE = 50 * 1024 * 1024;
/** A free Worker allows 50 calls to Koofr in one request, which joining more parts would pass. */
const MAX_PARTS = 20;
const UPLOAD_ID = /^[0-9a-f-]{36}$/;

const TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", svg: "image/svg+xml", heic: "image/heic",
  mp3: "audio/mpeg", m4a: "audio/mp4", m4b: "audio/mp4", flac: "audio/flac", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/ogg",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska",
  pdf: "application/pdf", txt: "text/plain", md: "text/markdown", epub: "application/epub+zip", zip: "application/zip",
};
export const mimeFor = (name: string) => TYPES[name.slice(name.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";
const INLINE = /^(image\/(png|jpeg|gif|webp|avif)|audio\/[\w.+-]+|video\/[\w.+-]+|application\/pdf|text\/(plain|markdown))$/;

const reply = (data: unknown, status = 200) => json({ data }, status);
const fail = (status: number) => json({ error: { code: "drive_error", message: "Request failed." } }, status);

/** "Drive/..." or "Trash/...", with nothing that could step outside those two folders. */
export function safe(path: unknown): string | null {
  if (typeof path !== "string" || path.length > 900) return null;
  const parts = path.split("/");
  if (parts[0] !== "Drive" && parts[0] !== "Trash") return null;
  return parts.every((p) => p && p !== "." && p !== ".." && p.length <= 240 && !/[\\\u0000-\u001f\u007f]/.test(p)) ? parts.join("/") : null;
}
const remote = (path: string) => `${ROOT}/${path.split("/").map(encodeURIComponent).join("/")}`;
const dav = (env: Env, method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit | null) =>
  fetch(remote(path), { method, body, headers: { ...headers, authorization: `Basic ${btoa(`${env.KOOFR_USER}:${env.KOOFR_APP_PASSWORD}`)}` } });

/** Creates each folder along the way. 405 means it is already there. */
async function makeFolders(env: Env, path: string) {
  await ensureFolders(env);
  const parts = path.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const made = await dav(env, "MKCOL", parts.slice(0, i).join("/"));
    if (!made.ok && made.status !== 405) throw new Error("koofr_folder");
  }
}

const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, e: string) =>
  e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()]);
const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/** The children of one folder, from a WebDAV PROPFIND reply. */
export function parseListing(xml: string, folder: string) {
  const prop = (block: string, tag: string) => new RegExp(`<(?:[\\w-]+:)?${tag}(?:\\s[^>]*)?>([^<]*)<`, "i").exec(block)?.[1] ?? "";
  return xml.split(/<(?:[\w-]+:)?response(?:\s[^>]*)?>/i).slice(1).flatMap((block) => {
    const href = decode(unescape(prop(block, "href"))).replace(/\/+$/, "");
    if (!href || href.endsWith(`/Offorodo/${folder}`)) return [];
    const name = href.slice(href.lastIndexOf("/") + 1);
    const dir = /<(?:[\w-]+:)?collection[\s/>]/i.test(block);
    const at = Date.parse(prop(block, "getlastmodified"));
    return [{ name, dir, size: dir ? 0 : Number(prop(block, "getcontentlength")) || 0, modified: Number.isNaN(at) ? null : new Date(at).toISOString(), mime: dir ? "" : mimeFor(name) }];
  });
}

/** Never overwrites: "photo.jpg" becomes "photo (2).jpg". */
async function freePath(env: Env, path: string) {
  const slash = path.lastIndexOf("/"), name = path.slice(slash + 1), dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 1; n <= 20; n++) {
    const next = n === 1 ? path : `${path.slice(0, slash + 1)}${stem} (${n})${ext}`;
    const found = await dav(env, "HEAD", next);
    if (found.status === 404) return next;
    if (!found.ok) throw new Error("koofr_head");
  }
  return null;
}

async function list(env: Env, path: string) {
  const ask = () => dav(env, "PROPFIND", path, { depth: "1" });
  let found = await ask();
  // The two top folders do not exist until something is put in them.
  if (found.status === 404 && (path === "Drive" || path === "Trash")) { await makeFolders(env, path); found = await ask(); }
  if (found.status === 404) return fail(404);
  if (!found.ok) return fail(502);
  return reply({ entries: parseListing(await found.text(), path), dav: { url: `${ROOT}/Drive`, user: env.KOOFR_USER } });
}

async function send(request: Request, env: Env, url: URL, path: string) {
  const range = request.headers.get("range");
  const found = await dav(env, "GET", path, range ? { range } : {});
  if (found.status !== 200 && found.status !== 206) return fail(found.status === 404 ? 404 : 502);
  const name = path.slice(path.lastIndexOf("/") + 1), mime = mimeFor(name);
  const show = INLINE.test(mime) && !url.searchParams.has("download");
  const headers = new Headers({
    "content-type": show ? mime : "application/octet-stream",
    "content-disposition": `${show ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
    "cache-control": "private, no-cache", "x-content-type-options": "nosniff",
  });
  for (const h of ["content-length", "content-range", "accept-ranges"]) { const v = found.headers.get(h); if (v) headers.set(h, v); }
  return new Response(found.body, { status: found.status, headers });
}

export async function driveRoutes(request: Request, env: Env, url: URL): Promise<Response | null> {
  const match = url.pathname.match(/^\/api\/v1\/drive(?:\/(file|folder|part|assemble|move|share))?$/);
  if (!match) return null;
  const action = match[1] ?? "", read = request.method === "GET";
  // Owner only, checked before anything else. Writes also need the origin and CSRF token.
  let userId: string;
  if (read) {
    const session = await currentSession(request, env);
    if (!session) return fail(401);
    if (session.guest || session.role !== "owner") return fail(403);
    userId = session.user_id as string;
  } else {
    const checked = await requireMutation(request, env);
    if (checked.response) return checked.response;
    if (checked.session.guest || checked.session.role !== "owner") return fail(403);
    userId = checked.session.user_id as string;
  }
  if (!configured(env)) return fail(503);
  const path = safe(url.searchParams.get("path"));

  if (read) {
    if (!path) return fail(400);
    if (action === "") return list(env, path);
    return action === "file" && path.includes("/") ? send(request, env, url, path) : fail(404);
  }

  if (request.method === "DELETE") {
    // Only what is already in Trash can be deleted for good.
    if (action !== "" || !path || !path.startsWith("Trash/")) return fail(400);
    const gone = await dav(env, "DELETE", path);
    return gone.ok || gone.status === 404 ? reply({ ok: true }) : fail(502);
  }
  if (request.method !== "POST") return fail(405);

  if (action === "file") {
    if (!path?.startsWith("Drive/") || !request.body) return fail(400);
    await makeFolders(env, path.slice(0, path.lastIndexOf("/")));
    const target = await freePath(env, path);
    if (!target) return fail(409);
    const sent = await dav(env, "PUT", target, { "content-type": mimeFor(target) }, request.body);
    return sent.ok ? reply({ path: target }, 201) : fail(502);
  }

  if (action === "part") {
    const upload = url.searchParams.get("upload") ?? "", index = Number(url.searchParams.get("index") ?? "x");
    if (!UPLOAD_ID.test(upload) || !Number.isInteger(index) || index < 0 || index >= MAX_PARTS || !request.body) return fail(400);
    await ensureFolders(env);
    await fetch(`${ROOT}/tmp`, { method: "MKCOL", headers: { authorization: `Basic ${btoa(`${env.KOOFR_USER}:${env.KOOFR_APP_PASSWORD}`)}` } });
    const sent = await dav(env, "PUT", `tmp/${upload}-${index}`, { "content-type": "application/octet-stream" }, request.body);
    return sent.ok ? reply({ ok: true }) : fail(502);
  }

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;

  if (action === "assemble") {
    const target = safe(body.path), upload = String(body.upload ?? ""), parts = Number(body.parts), size = Number(body.size);
    if (!target?.startsWith("Drive/") || !UPLOAD_ID.test(upload) || !Number.isInteger(parts) || parts < 1 || parts > MAX_PARTS || !Number.isInteger(size) || size < 1) return fail(400);
    await makeFolders(env, target.slice(0, target.lastIndexOf("/")));
    const free = await freePath(env, target);
    if (!free) return fail(409);
    return (await joinParts(env, upload, parts, size, remote(free))) ? reply({ path: free }, 201) : fail(502);
  }

  if (action === "folder") {
    const folder = safe(body.path);
    if (!folder?.startsWith("Drive/")) return fail(400);
    await makeFolders(env, folder.slice(0, folder.lastIndexOf("/")));
    const made = await dav(env, "MKCOL", folder);
    return made.ok ? reply({ path: folder }, 201) : fail(made.status === 405 ? 409 : 502);
  }

  // Rename, move, move to Trash and restore are all one WebDAV MOVE.
  if (action === "move") {
    const from = safe(body.from), to = safe(body.to);
    if (!from?.includes("/") || !to?.includes("/") || to === from || to.startsWith(`${from}/`)) return fail(400);
    await makeFolders(env, to.slice(0, to.lastIndexOf("/")));
    const moved = await dav(env, "MOVE", from, { destination: remote(to), overwrite: "F" });
    return moved.ok ? reply({ path: to }) : fail(moved.status === 412 ? 409 : moved.status === 404 ? 404 : 502);
  }

  // A copy goes into the Library, which already handles publishing, guests and backups.
  if (action === "share") {
    const from = safe(body.path);
    if (!from?.startsWith("Drive/")) return fail(400);
    const head = await dav(env, "HEAD", from);
    if (!head.ok) return fail(head.status === 404 ? 404 : 502);
    const name = from.slice(from.lastIndexOf("/") + 1), fileId = crypto.randomUUID();
    const pathname = `koofr/${fileId}${/\.[a-z0-9]{1,8}$/i.exec(name)?.[0].toLowerCase() ?? ""}`;
    await ensureFolders(env);
    const copied = await dav(env, "COPY", from, { destination: `${ROOT}/library/${pathname.slice(6)}`, overwrite: "F" });
    if (!copied.ok) return fail(502);
    await env.DB.prepare("INSERT INTO library_files (id,user_id,pathname,name,mime,size,created_at) VALUES (?,?,?,?,?,?,?)")
      .bind(fileId, userId, pathname, name.slice(0, 200), mimeFor(name), Number(head.headers.get("content-length")) || 0, new Date().toISOString()).run();
    return reply({ id: fileId }, 201);
  }
  return fail(404);
}
