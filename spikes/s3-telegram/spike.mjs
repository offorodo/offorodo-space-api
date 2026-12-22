#!/usr/bin/env node
// Spike S3 — live Telegram behaviour for Offorodo Space storage. Node >= 20, no dependencies.
// Usage: BOT_TOKEN=... CHAT_ID=-100... node spike.mjs [--big] [--rate=30] [--keep] [--out=report.json]
// Uses a PRIVATE TEST CHANNEL. Sends test files only. Token is never written to the report; ids are hashed.
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const A = Object.fromEntries(process.argv.slice(2).map(a => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
const TOKEN = process.env.BOT_TOKEN, CHAT = process.env.CHAT_ID, BASE = process.env.TG_API_BASE || 'https://api.telegram.org';
if (!TOKEN || !CHAT) { console.error('Set BOT_TOKEN and CHAT_ID'); process.exit(2); }
const sha = b => createHash('sha256').update(b).digest('hex'); const h8 = s => sha(Buffer.from(String(s))).slice(0, 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const report = { started_at: new Date().toISOString(), api_base: BASE === 'https://api.telegram.org' ? 'live' : 'NOT-LIVE (mock or custom)', steps: [], notes: [] };
const step = (name, ok, data) => { report.steps.push({ name, ok, ...data }); console.log(ok ? 'PASS' : 'FAIL', name, JSON.stringify(data)); };
async function call(method, params = {}, form) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const t0 = performance.now(); let res;
    res = await fetch(`${BASE}/bot${TOKEN}/${method}`, form ? { method: 'POST', body: form } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) });
    const j = await res.json().catch(() => ({})); const ms = performance.now() - t0;
    if (res.status === 429) { const ra = j.parameters?.retry_after ?? 1; report.rate429 = (report.rate429 || 0) + 1; report.retry_after_seen = [...(report.retry_after_seen || []), ra]; await sleep(ra * 1000 + 200); continue; }
    return { status: res.status, j, ms };
  }
  throw new Error('too many 429s');
}
async function sendDoc(bytes, caption, name = 'chunk.bin') {
  const f = new FormData(); f.set('chat_id', CHAT); f.set('caption', caption.slice(0, 1024)); f.set('disable_notification', 'true');
  f.set('document', new Blob([bytes]), name); return call('sendDocument', {}, f);
}
const created = [];
async function main() {
  const me = await call('getMe'); step('getMe', me.j.ok, { username: me.j.result?.username });
  const chat = await call('getChat', { chat_id: CHAT }); step('getChat', chat.j.ok, { type: chat.j.result?.type, error: chat.j.description });
  if (!me.j.ok || !chat.j.ok) return;
  // 1. upload + getFile + download + hash for several sizes
  const sizes = [1024, 1024 * 1024, 16 * 1024 * 1024];
  for (const size of sizes) {
    const bytes = randomBytes(size); const digest = sha(bytes);
    const cap = JSON.stringify({ app: 'offorodo-space', spike: 'S3', sha256: digest, size, v: 1 });
    const up = await sendDoc(bytes, cap); const d = up.j.result?.document;
    if (!up.j.ok) { step(`upload ${size}`, false, { status: up.status, error: up.j.description }); continue; }
    created.push(up.j.result.message_id);
    const gf = await call('getFile', { file_id: d.file_id });
    let dl = null, okHash = false, dlMs = null;
    if (gf.j.ok) { const t0 = performance.now(); const r = await fetch(`${BASE}/file/bot${TOKEN}/${gf.j.result.file_path}`); dl = Buffer.from(await r.arrayBuffer()); dlMs = Math.round(performance.now() - t0); okHash = sha(dl) === digest; }
    step(`roundtrip ${size}`, up.j.ok && gf.j.ok && okHash, { upload_ms: Math.round(up.ms), download_ms: dlMs, reported_size: d.file_size, size_match: d.file_size === size, hash_match: okHash,
      message_id_present: !!up.j.result.message_id, file_id_hash: h8(d.file_id), getFile_error: gf.j.description });
  }
  // 2. size-limit probes (opt-in)
  if (A.big) for (const mb of [21, 51]) {
    const bytes = randomBytes(mb * 1024 * 1024); const up = await sendDoc(bytes, `{"spike":"S3","probe":${mb}}`);
    if (!up.j.ok) { step(`probe upload ${mb} MiB`, true, { accepted: false, status: up.status, error: up.j.description }); continue; }
    created.push(up.j.result.message_id); const gf = await call('getFile', { file_id: up.j.result.document.file_id });
    step(`probe upload ${mb} MiB`, true, { accepted: true, getFile_ok: gf.j.ok, getFile_error: gf.j.description });
  }
  // 3. rate probe
  const N = Number(A.rate || 0);
  if (N) { const t0 = performance.now(); const lat = []; for (let i = 0; i < N; i++) { const r = await sendDoc(Buffer.from('r' + i), `{"spike":"S3","rate":${i}}`, 'r.txt'); if (r.j.ok) created.push(r.j.result.message_id); lat.push(Math.round(r.ms)); }
    const secs = (performance.now() - t0) / 1000; step('rate probe', true, { sent: N, seconds: +secs.toFixed(1), msgs_per_sec: +(N / secs).toFixed(2), http429: report.rate429 || 0, retry_after_seen: report.retry_after_seen || [] }); }
  // 4. recovery anchor: pin manifest message, read it back through getChat
  const manifest = Buffer.from(JSON.stringify({ spike: 'S3', kind: 'manifest', at: report.started_at }));
  const mu = await sendDoc(manifest, '{"spike":"S3","kind":"manifest"}', 'manifest.json');
  if (mu.j.ok) { created.push(mu.j.result.message_id); const pin = await call('pinChatMessage', { chat_id: CHAT, message_id: mu.j.result.message_id, disable_notification: true });
    const c2 = await call('getChat', { chat_id: CHAT }); const pm = c2.j.result?.pinned_message;
    const back = pm?.document?.file_id === mu.j.result.document.file_id;
    let content_ok = false; if (back) { const gf = await call('getFile', { file_id: pm.document.file_id }); if (gf.j.ok) { const r = await fetch(`${BASE}/file/bot${TOKEN}/${gf.j.result.file_path}`); content_ok = sha(Buffer.from(await r.arrayBuffer())) === sha(manifest); } }
    step('recovery anchor (pin + getChat)', pin.j.ok && back && content_ok, { pin_ok: pin.j.ok, pin_error: pin.j.description, pinned_file_id_matches: back, pinned_content_matches: content_ok });
    await call('unpinChatMessage', { chat_id: CHAT, message_id: mu.j.result.message_id }); }
  else step('recovery anchor (pin + getChat)', false, { error: mu.j.description });
  // 5. delete (fresh message, <48h)
  const dm = await sendDoc(Buffer.from('del'), '{"spike":"S3","kind":"delete-test"}', 'd.txt');
  if (dm.j.ok) { const del = await call('deleteMessage', { chat_id: CHAT, message_id: dm.j.result.message_id }); step('deleteMessage (fresh)', del.j.ok, { error: del.j.description }); }
  report.notes.push('Not testable by this script: deleteMessage on messages older than 48h; whether a bot can list channel history (there is no API method for it; confirm by reading the current Bot API reference).');
}
try { await main(); } catch (e) { step('script error', false, { error: String(e.message || e) }); }
finally {
  if (!A.keep) for (const id of created) { try { await call('deleteMessage', { chat_id: CHAT, message_id: id }); } catch {} }
  report.finished_at = new Date().toISOString(); report.created_messages = created.length; report.cleaned_up = !A.keep;
  const out = A.out || 's3-report.json'; writeFileSync(out, JSON.stringify(report, null, 2)); console.log('report written to', out);
  process.exit(report.steps.every(s => s.ok) ? 0 : 1);
}