// Spikes S1 (PBKDF2 CPU), S2 (D1 rows written/read), S4 (stream 16 MiB to Telegram), S5 (stream chunk back), S6 (streaming SHA-256).
// Each route returns JSON. CPU time is NOT visible inside the Worker: read it from `wrangler tail --format json` (cpuTime) or the dashboard.
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const sum = rs => rs.reduce((a, r) => ({ rows_read: a.rows_read + (r.meta.rows_read || 0), rows_written: a.rows_written + (r.meta.rows_written || 0) }), { rows_read: 0, rows_written: 0 });
export default { async fetch(req, env) {
  const u = new URL(req.url); const db = env.DB; const now = new Date().toISOString();
  try {
    if (u.pathname === '/s1/pbkdf2') { const iter = Number(u.searchParams.get('iter') || 100000);
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('correct horse battery staple'), 'PBKDF2', false, ['deriveBits']);
      const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: crypto.getRandomValues(new Uint8Array(16)), iterations: iter }, key, 256);
      return Response.json({ spike: 'S1', iterations: iter, derived_bytes: bits.byteLength }); }
    if (u.pathname === '/s6/sha256' && req.method === 'POST') { const ds = new crypto.DigestStream('SHA-256'); let n = 0;
      const [a, b] = req.body.tee(); await Promise.all([a.pipeTo(ds), (async () => { const r = b.getReader(); for (;;) { const x = await r.read(); if (x.done) break; n += x.value.length; } })()]);
      return Response.json({ spike: 'S6', bytes: n, sha256: hex(await ds.digest) }); }
    if (u.pathname === '/s4/tg-upload' && req.method === 'POST') { const bytes = await req.arrayBuffer(); const f = new FormData();
      f.set('chat_id', env.CHAT_ID); f.set('disable_notification', 'true'); f.set('caption', '{"spike":"S4"}'); f.set('document', new Blob([bytes]), 'chunk.bin');
      const r = await fetch(`${env.TG_API_BASE}/bot${env.BOT_TOKEN}/sendDocument`, { method: 'POST', body: f }); const j = await r.json();
      return Response.json({ spike: 'S4', bytes: bytes.byteLength, telegram_status: r.status, ok: j.ok, message_id: j.result?.message_id, file_id: j.result?.document?.file_id, error: j.description }); }
    if (u.pathname === '/s5/tg-download') { const gf = await (await fetch(`${env.TG_API_BASE}/bot${env.BOT_TOKEN}/getFile`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file_id: u.searchParams.get('file_id') }) })).json();
      if (!gf.ok) return Response.json({ spike: 'S5', ok: false, error: gf.description }, { status: 502 });
      const r = await fetch(`${env.TG_API_BASE}/file/bot${env.BOT_TOKEN}/${gf.result.file_path}`); return new Response(r.body, { headers: { 'content-type': 'application/octet-stream', 'x-spike': 'S5' } }); }
    if (u.pathname === '/s2/create') { const id = 'fil_' + crypto.randomUUID();
      const rs = await db.batch([
        db.prepare('INSERT INTO files (id,vault_id,parent_id,name,size,sha256,updated_at) VALUES (?,?,?,?,?,?,?)').bind(id, 'v1', 'root', id + '.md', 2000, 'ab', now),
        db.prepare('INSERT INTO file_versions (id,file_id,revision,size,sha256,created_at) VALUES (?,?,?,?,?,?)').bind('ver_' + id, id, 1, 2000, 'ab', now),
        db.prepare('INSERT INTO file_bodies (file_id,revision,content) VALUES (?,?,?)').bind(id, 1, 'x'.repeat(2000)),
        db.prepare('INSERT INTO usage_counters (day,name,value) VALUES (?,?,1) ON CONFLICT(day,name) DO UPDATE SET value=value+1').bind(now.slice(0, 10), 'notes_written')]);
      return Response.json({ spike: 'S2', id, rows_written_per_statement: rs.map(r => r.meta.rows_written), total: sum(rs) }); }
    if (u.pathname === '/s2/edit') { const id = u.searchParams.get('id');
      const rs = await db.batch([
        db.prepare('UPDATE files SET revision=revision+1,size=?,sha256=?,updated_at=? WHERE id=?').bind(2100, 'cd', now, id),
        db.prepare('INSERT INTO file_versions (id,file_id,revision,size,sha256,created_at) VALUES (?,?,?,?,?,?)').bind('ver2_' + id, id, 2, 2100, 'cd', now),
        db.prepare('INSERT INTO file_bodies (file_id,revision,content) VALUES (?,?,?)').bind(id, 2, 'y'.repeat(2100)),
        db.prepare('INSERT INTO usage_counters (day,name,value) VALUES (?,?,1) ON CONFLICT(day,name) DO UPDATE SET value=value+1').bind(now.slice(0, 10), 'notes_written')]);
      return Response.json({ spike: 'S2', rows_written_per_statement: rs.map(r => r.meta.rows_written), total: sum(rs) }); }
    if (u.pathname === '/s2/list') { const r = await db.prepare('SELECT id,name,revision FROM files WHERE vault_id=? AND parent_id=? ORDER BY name LIMIT 50').bind('v1', 'root').all(); return Response.json({ spike: 'S2', rows: r.results.length, rows_read: r.meta.rows_read }); }
    if (u.pathname === '/s2/count') { const r = await db.prepare('SELECT COUNT(*) c FROM files WHERE vault_id=?').bind('v1').all(); return Response.json({ spike: 'S2', count: r.results[0].c, rows_read: r.meta.rows_read }); }
    return new Response('offorodo spikes: /s1/pbkdf2?iter= /s2/{create,edit,list,count} /s4/tg-upload /s5/tg-download /s6/sha256\n');
  } catch (e) { return Response.json({ error: String(e.message || e) }, { status: 500 }); }
} };