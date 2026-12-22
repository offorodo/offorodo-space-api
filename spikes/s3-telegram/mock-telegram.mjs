// Minimal in-memory Telegram Bot API mock used ONLY to self-test spike.mjs. It proves the script's logic, NOT Telegram's behaviour.
import http from 'node:http';
import { createHash } from 'node:crypto';
export function startMock({ port = 0, rateLimitAfter = 0, maxDownload = 20 * 1024 * 1024, maxUpload = 50 * 1024 * 1024 } = {}) {
  const msgs = new Map(); let nextId = 100; let pinned = null; let sent = 0; let blockedUntil = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c); const body = Buffer.concat(chunks);
    const u = new URL(req.url, 'http://x'); const json = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const m = u.pathname.match(/^\/(file\/)?bot[^/]+\/(.*)$/); if (!m) return json({ ok: false }, 404);
    if (m[1]) { const id = m[2].replace('files/', ''); const f = [...msgs.values()].find(x => x.file_path === m[2]); if (!f) return json({ ok: false }, 404); res.writeHead(200); return res.end(f.bytes); }
    const method = m[2]; let p = {}; const ct = req.headers['content-type'] || '';
    if (ct.includes('application/json') && body.length) p = JSON.parse(body.toString());
    if (ct.includes('multipart/form-data')) {
      const bnd = Buffer.from('--' + ct.split('boundary=')[1]); let pos = body.indexOf(bnd);
      while (pos !== -1) { const next = body.indexOf(bnd, pos + bnd.length); if (next === -1) break;
        const part = body.subarray(pos + bnd.length + 2, next - 2); const hs = part.indexOf('\r\n\r\n'); const head = part.subarray(0, hs).toString('latin1');
        const name = /name="([^"]+)"/.exec(head)[1]; const raw = part.subarray(hs + 4); p[name] = /filename=/.test(head) ? Buffer.from(raw) : raw.toString(); pos = next; }
    }
    if (method === 'getMe') return json({ ok: true, result: { id: 1, is_bot: true, username: 'mock_bot' } });
    if (method === 'getChat') return json({ ok: true, result: { id: -1001, type: 'channel', title: 'mock', ...(pinned ? { pinned_message: msgs.get(pinned).message } : {}) } });
    if (method === 'sendDocument') {
      if (Date.now() < blockedUntil) return json({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 1', parameters: { retry_after: 1 } }, 429);
      sent++; if (rateLimitAfter && sent % rateLimitAfter === 0) { blockedUntil = Date.now() + 1000; return json({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 1', parameters: { retry_after: 1 } }, 429); }
      const bytes = p.document; if (bytes.length > maxUpload) return json({ ok: false, error_code: 413, description: 'Request Entity Too Large' }, 413);
      const id = nextId++; const fid = 'FID' + id; const fuid = 'FU' + id;
      const message = { message_id: id, chat: { id: -1001 }, caption: p.caption, document: { file_id: fid, file_unique_id: fuid, file_size: bytes.length, file_name: 'x.bin' } };
      msgs.set(id, { message, bytes, file_id: fid, file_path: 'documents/file_' + id + '.bin' }); return json({ ok: true, result: message });
    }
    if (method === 'getFile') { const f = [...msgs.values()].find(x => x.file_id === p.file_id); if (!f) return json({ ok: false, error_code: 400, description: 'Bad Request: invalid file_id' }, 400);
      if (f.bytes.length > maxDownload) return json({ ok: false, error_code: 400, description: 'Bad Request: file is too big' }, 400);
      return json({ ok: true, result: { file_id: f.file_id, file_unique_id: 'x', file_size: f.bytes.length, file_path: f.file_path } }); }
    if (method === 'pinChatMessage') { pinned = Number(p.message_id); return json({ ok: true, result: true }); }
    if (method === 'unpinChatMessage') { pinned = null; return json({ ok: true, result: true }); }
    if (method === 'deleteMessage') { const ok = msgs.delete(Number(p.message_id)); return json(ok ? { ok: true, result: true } : { ok: false, error_code: 400, description: 'Bad Request: message to delete not found' }, ok ? 200 : 400); }
    return json({ ok: false, error_code: 404, description: 'Not Found' }, 404);
  });
  return new Promise(r => server.listen(port, '127.0.0.1', () => r({ server, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}