// Server room Zombie Labirin untuk Cloudflare Pages (butuh binding D1 bernama DB).
// Tugasnya hanya membuat kode room dan mempertemukan pemain (signaling WebRTC).
const STALE = 3 * 60 * 1000; // room dianggap mati jika host diam 3 menit
const ABC = 'ACDEFGHJKMNPQRTUVWXY34679'; // tanpa karakter yang mirip (0/O, 1/I, 2/Z, 5/S, 8/B)
const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const randomText = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), v => ABC[v % ABC.length]).join('');

// STUN gratis. Opsional: isi TURN_KEY_ID dan TURN_KEY_API_TOKEN (Cloudflare Realtime TURN).
async function iceServers(env) {
  const stun = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return stun;
  try {
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + env.TURN_KEY_API_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: 14400 })
    });
    if (res.ok) return (await res.json()).iceServers;
  } catch {}
  return stun;
}

async function room(req, env) {
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  if (!env.DB) return json({ error: 'nodb' }, 500);
  let m;
  try {
    const raw = await req.text();
    if (raw.length > 30000) return json({ error: 'size' }, 413);
    m = JSON.parse(raw);
  } catch { return json({ error: 'json' }, 400); }
  const sql = (q, ...v) => env.DB.prepare(q).bind(...v);

  if (m.a === 'create') {
    await env.DB.batch([
      sql('CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, key TEXT, t INTEGER)'),
      sql('CREATE TABLE IF NOT EXISTS signals (code TEXT, id TEXT, kind TEXT, sdp TEXT, PRIMARY KEY (code, id, kind))')
    ]);
    await env.DB.batch([
      sql('DELETE FROM rooms WHERE t < ?', Date.now() - STALE),
      sql('DELETE FROM signals WHERE code NOT IN (SELECT code FROM rooms)')
    ]);
    for (let tries = 0; tries < 5; tries++) {
      const code = randomText(5), key = randomText(24);
      const r = await sql('INSERT OR IGNORE INTO rooms VALUES (?, ?, ?)', code, key, Date.now()).run();
      if (r.meta.changes) return json({ code, key, ice: await iceServers(env) });
    }
    return json({ error: 'busy' }, 503);
  }

  const code = String(m.code || '');
  if (!/^[A-Z0-9]{5}$/.test(code)) return json({ error: 'notfound' }, 404);
  let found;
  try { found = await sql('SELECT key, t FROM rooms WHERE code = ?', code).first(); }
  catch { return json({ error: 'notfound' }, 404); } // tabel belum ada: belum pernah ada room
  if (!found || Date.now() - found.t > STALE) return json({ error: 'notfound' }, 404);
  const sdpOk = s => typeof s === 'string' && s.length > 20 && s.length < 20000;
  const idOk = /^[A-Z0-9]{12}$/.test(m.id || '');
  const put = (id, kind, sdp) => sql('INSERT OR REPLACE INTO signals VALUES (?, ?, ?, ?)', code, id, kind, sdp).run();

  if (m.a === 'ice') return json({ ice: await iceServers(env) });
  if (m.a === 'join') {
    if (!sdpOk(m.offer)) return json({ error: 'offer' }, 400);
    const n = await sql("SELECT COUNT(*) AS n FROM signals WHERE code = ? AND kind = 'offer'", code).first('n');
    if (n >= 20) return json({ error: 'busy' }, 429);
    const id = randomText(12);
    await put(id, 'offer', m.offer);
    return json({ id });
  }
  if (m.a === 'get' && idOk) {
    const row = await sql("DELETE FROM signals WHERE code = ? AND id = ? AND kind = 'answer' RETURNING sdp", code, m.id).first();
    return json({ answer: row ? row.sdp : null });
  }

  // di bawah ini hanya untuk host
  if (m.key !== found.key) return json({ error: 'key' }, 403);
  if (m.a === 'poll') {
    if (Date.now() - found.t > 30000) await sql('UPDATE rooms SET t = ? WHERE code = ?', Date.now(), code).run();
    const { results } = await sql("DELETE FROM signals WHERE code = ? AND kind = 'offer' RETURNING id, sdp", code).all();
    return json({ offers: results.map(r => ({ id: r.id, offer: r.sdp })) });
  }
  if (m.a === 'answer' && idOk && sdpOk(m.answer)) { await put(m.id, 'answer', m.answer); return json({ ok: true }); }
  if (m.a === 'close') {
    await env.DB.batch([sql('DELETE FROM signals WHERE code = ?', code), sql('DELETE FROM rooms WHERE code = ?', code)]);
    return json({ ok: true });
  }
  return json({ error: 'action' }, 400);
}

export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname !== '/api/room') return env.ASSETS.fetch(req);
    try { return await room(req, env); } catch (e) { return json({ error: 'server' }, 500); }
  }
};
