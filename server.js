// Boro Kings multiplayer server: serves the game and relays players live.
// Run: npm install && npm start   (PORT env var, default 3000)
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { createAccounts } = require('./accounts');

const PORT = process.env.PORT || 3000;
// index.html can sit next to server.js (easiest) or in a public/ folder
const GAME = fs.existsSync(path.join(__dirname, 'index.html')) ? path.join(__dirname, 'index.html') : path.join(__dirname, 'public', 'index.html');
const MAX_PLAYERS = +(process.env.MAX_PLAYERS || 150);
const MAX_MSG = 4096;        // presence size cap
const MAX_FRAME = 16384;     // street snapshots are bigger
const NEAR = 1200;           // street snapshots only go to players this close (game pixels)
const DATA = process.env.DATA_FILE || path.join(__dirname, 'world.json');

// ---------- shared world (turf), saved to world.json ----------
// bump RESET_ID to wipe the shared turf map once (hoods go back to their original gangs)
const RESET_ID = '2026-12-10-day1';
let world = { turf: {}, seeded: false, resetId: RESET_ID, epoch: Date.now() - 60000 };
try { const w = JSON.parse(fs.readFileSync(DATA, 'utf8')); if (w && typeof w.turf === 'object') world = { turf: w.turf, seeded: !!w.seeded, resetId: w.resetId, epoch: +w.epoch || Date.now() - 60000, turfFix: w.turfFix, rap: w.rap && typeof w.rap === 'object' ? w.rap : {}, money: w.money && typeof w.money === 'object' ? w.money : {} }; } catch {}
if (world.resetId !== RESET_ID) {
  try { if (fs.existsSync(DATA)) fs.copyFileSync(DATA, DATA + '.backup-' + Date.now()); } catch {}
  world = { turf: {}, seeded: false, resetId: RESET_ID, epoch: Date.now() - 60000, rap: world.rap || {}, money: world.money || {} };
  try { fs.writeFileSync(DATA, JSON.stringify(world)); } catch {}
  console.log('[world] turf reset to defaults (' + RESET_ID + ')');
}
if (!world.rap || typeof world.rap !== 'object') world.rap = {};
if (!world.money || typeof world.money !== 'object') world.money = {};
// bump TURF_FIX to put every hood back to its original gang without resetting the day
const TURF_FIX = '2026-12-10-mix';
if (world.turfFix !== TURF_FIX) { world.turf = {}; world.seeded = false; world.turfFix = TURF_FIX; try { fs.writeFileSync(DATA, JSON.stringify(world)); } catch {} console.log('[world] turf back to defaults (' + TURF_FIX + ')'); }
// ---------- ranked rap battles: server referees, keeps the global fame board ----------
const battles = new Map(); // id -> {a, b, an, bn, sa, sb, t}
let bseq = 0;
const FAME_MAX = 30000; // v63: music fame tops out at 30K
for (const e of Object.values(world.rap || {})) if (e && e.f > FAME_MAX) e.f = FAME_MAX;
const rapKey = n => String(n || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 14);
const rapEntry = n => { const k = rapKey(n); if (!k) return null; return world.rap[k] || (world.rap[k] = { n: String(n).slice(0, 14), f: 0, w: 0, l: 0 }); };
const rapTop = () => Object.values(world.rap).filter(e => e.f > 0 || e.w + e.l > 0).sort((a, b) => b.f - a.f || b.w - a.w).slice(0, 25).map(e => ({ n: e.n, f: Math.min(FAME_MAX, e.f), w: e.w, l: e.l }));
// ---------- money board: richest online players (kept in the world, so it survives updates) ----------
const monTop = () => Object.values(world.money).filter(e => e.m > 0).sort((a, b) => b.m - a.m).slice(0, 25).map(e => ({ n: e.n, m: e.m }));
let monT = null;
function monBoard() { if (monT) return; monT = setTimeout(() => { monT = null; const out = JSON.stringify({ t: 'monb', top: monTop() }); for (const ws of clients.keys()) if (ws.readyState === 1) ws.send(out); }, 2000); }
// ---------- version check: lets open pages know a new update was deployed ----------
let VER = { h: '', v: '', t: '' };
try {
  const src = fs.readFileSync(GAME, 'utf8');
  VER.h = require('crypto').createHash('sha1').update(src).digest('hex').slice(0, 12);
  const m = src.match(/\['(v\d+[a-z]?)','this update','((?:[^'\\]|\\.)*)'\]/);
  if (m) { VER.v = m[1]; VER.t = m[2].replace(/\\(.)/g, '$1').slice(0, 600); }
} catch {}
const SETS = new Set(['crips', 'bloods', 'opp', 'solo', 'none']);
// player crews: "c:Name|#rrggbb"
const CREW_RE = /^c:([A-Za-z0-9 .'-]{2,16})\|(#[0-9a-f]{6})$/;
const turfOK = o => typeof o === 'string' && (SETS.has(o) || (CREW_RE.test(o) && !cleanChat(o.match(CREW_RE)[1]).includes('*')));
let saveT = null;
// the world is also kept in Postgres (when DATABASE_URL is set), because Render wipes world.json on every redeploy
let kvSet = null;
const saveWorld = () => { clearTimeout(saveT); saveT = setTimeout(() => { const js = JSON.stringify(world); fs.writeFile(DATA, js, () => {}); if (kvSet) kvSet('world', js).catch(e => console.error('[world] db save failed:', e.message)); }, 2000); };
// after a restart with no saved world, players who were online can put the last map they saw back (freshest copy wins)
world.fresh = !world.seeded; world.bootT = Date.now(); world.restoreT = 0;

// ---------- chat filter (slurs always blocked) ----------
const BAD = [
  'n+i+g+g+(?:a|e+r|uh|az|ers|as)?s?', 'n+i+g+s?', 'n+i+g+l+e+t', 'f+a+g+(?:g+o+t+)?s?', 'f+a+g+o+t+s?', 'd+y+k+e+s?', 'k+i+k+e+s?', 'c+h+i+n+k+s?', 's+p+i+c+s?', 'w+e+t+b+a+c+k+s?',
  'g+o+o+k+s?', 't+r+a+n+n+(?:y|i+e)s?', 'r+e+t+a+r+d+(?:e+d)?s?', 'c+o+o+n+s?', 'b+e+a+n+e+r+s?', 'p+a+k+i+s?', 'r+a+g+h+e+a+d+s?', 't+o+w+e+l+h+e+a+d+s?', 'c+u+n+t+s?', 'w+h+o+r+e+s?', 'b+i+t+c+h+(?:e+s)?',
];
const BAD_RE = new RegExp('^(?:' + BAD.join('|') + ')$');
const LEET = { '0': 'o', '1': 'i', '!': 'i', '3': 'e', '4': 'a', '@': 'a', '5': 's', '$': 's', '7': 't', '9': 'g' };
function cleanChat(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯]/g, '').slice(0, 80)
    .split(/(\s+)/).map(w => {
      const n = w.toLowerCase().split('').map(c => LEET[c] || c).join('').replace(/[^a-z]/g, '');
      return n && BAD_RE.test(n) ? '*'.repeat(Math.min(8, w.length)) : w;
    }).join('');
}

// ---------- owner admin page (/admin). Needs ADMIN_KEY set on the host. ----------
const ADMIN_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Boro Kings admin</title>
<style>body{font:15px system-ui,sans-serif;background:#120e1e;color:#eee;margin:0;padding:24px;max-width:860px}h1{font-size:20px}input,button{font:inherit;padding:8px 10px;border-radius:6px;border:1px solid #444;background:#1e1830;color:#eee}button{cursor:pointer;background:#3a2a6a}table{border-collapse:collapse;width:100%;margin-top:14px}td,th{padding:7px 8px;border-bottom:1px solid #2c2748;text-align:left}th{color:#aaa;font-weight:600}.note{color:#aaa;font-size:13px}.temp{background:#103a20;padding:10px;border-radius:6px;margin:10px 0}.err{color:#ff7a7a}</style></head><body>
<h1>Boro Kings · players</h1><p class="note">Passwords are never stored or shown. You can give a player a new temporary password; they log in with it and their saves stay.</p>
<p><input id="k" type="password" placeholder="Admin key" autocomplete="current-password" size="28"> <button id="go">Show players</button></p><div id="msg"></div><div id="out"></div>
<script>const $=s=>document.querySelector(s);let K='';const esc=t=>String(t).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const dt=t=>t?new Date(t).toLocaleString():'-';
async function api(p,o={}){const r=await fetch('/api/admin/'+p,{...o,headers:{'X-Admin-Key':K,'Content-Type':'application/json'}});const j=await r.json().catch(()=>({error:'Server problem'}));if(!r.ok)throw new Error(j.error||'Error');return j}
async function load(){$('#msg').innerHTML='';try{const j=await api('users');$('#out').innerHTML='<p class="note">'+j.users.length+' players · storage: '+esc(j.storage)+(j.storage==='file'?' (wiped on every Render redeploy)':'')+'</p><table><tr><th>Username</th><th>Joined</th><th>Saves</th><th>Last save</th><th></th></tr>'+j.users.map(u=>'<tr><td>'+esc(u.user)+'</td><td>'+dt(u.created)+'</td><td>'+u.saves+'</td><td>'+dt(u.last)+'</td><td><button data-r="'+esc(u.user)+'">Reset password</button></td></tr>').join('')+'</table>'}catch(e){$('#msg').innerHTML='<p class="err">'+esc(e.message)+'</p>'}}
$('#go').onclick=()=>{K=$('#k').value;load()};$('#k').onkeydown=e=>{if(e.key==='Enter'){K=$('#k').value;load()}};
$('#out').onclick=async e=>{const u=e.target.dataset&&e.target.dataset.r;if(!u||!confirm('Give '+u+' a new temporary password? Their old password stops working.'))return;try{const j=await api('reset',{method:'POST',body:JSON.stringify({user:u})});$('#msg').innerHTML='<div class="temp">New temporary password for <b>'+esc(u)+'</b>: <b>'+esc(j.temp)+'</b><br><span class="note">Send it to them privately. This is the only time it is shown.</span></div>'}catch(er){$('#msg').innerHTML='<p class="err">'+esc(er.message)+'</p>'}};
</script></body></html>`;

// ---------- static files ----------
const accounts = createAccounts();
kvSet = accounts.kvSet;
const worldReady = accounts.kvGet ? accounts.kvGet('world').then(js => {
  if (!js) { console.log('[world] nothing saved in the database yet'); if (world.seeded) saveWorld(); return; }
  try {
    const w = JSON.parse(js);
    if (w && typeof w.turf === 'object' && w.resetId === RESET_ID) {
      world.turf = w.turf; world.seeded = !!w.seeded; world.epoch = +w.epoch || world.epoch; world.turfFix = w.turfFix || TURF_FIX; world.rap = w.rap && typeof w.rap === 'object' ? w.rap : world.rap; world.money = w.money && typeof w.money === 'object' ? w.money : world.money;
      world.fresh = !world.seeded; console.log('[world] loaded from the database (' + Object.keys(world.turf).length + ' hoods)');
    }
  } catch (e) { console.error('[world] bad saved world:', e.message); }
}).catch(e => console.error('[world] db load failed:', e.message)) : Promise.resolve();
const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (url.startsWith('/api/')) { await accounts.handle(req, res); return; }
  if (url === '/' || url === '/index.html') {
    fs.readFile(GAME, (err, data) => {
      if (err) { res.writeHead(500); return res.end('Game file missing: upload index.html next to server.js'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  } else if (url === '/admin') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    res.end(ADMIN_HTML);
  } else if (url === '/dl' && req.method === 'POST') { // save-file download that works even where blob downloads are blocked
    let size = 0; const chunks = [];
    req.on('data', ch => { size += ch.length; if (size > 6 * 1024 * 1024) { res.writeHead(413); res.end('Too big'); req.destroy(); } else chunks.push(ch); });
    req.on('end', () => {
      if (res.headersSent) return;
      const q = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const data = q.get('data') || '', fn = (q.get('fn') || 'BoroKings-save.json').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80) || 'BoroKings-save.json';
      if (!data) { res.writeHead(400); return res.end('No save data'); }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="' + fn + '"', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(data);
    });
  } else if (url === '/ver') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(VER));
  } else if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, players: clients.size, turf: Object.keys(world.turf).length, accounts: accounts.kind }));
  } else { res.writeHead(404); res.end('Not found'); }
});

// ---------- relay ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_FRAME });
const clients = new Map(); // ws -> {peer, presence, tokens, last}
let seq = 0, dirty = false;
const newPeer = () => (Date.now().toString(36) + (seq++).toString(36) + Math.random().toString(36).slice(2, 6));

wss.on('connection', ws => {
  if (clients.size >= MAX_PLAYERS) { ws.send(JSON.stringify({ t: 'full' })); return ws.close(); }
  const c = { peer: newPeer(), presence: {}, tokens: 40, alive: true };
  clients.set(ws, c);
  ws.send(JSON.stringify({ t: 'hello', peer: c.peer, now: Date.now(), turf: world.seeded ? world.turf : null, epoch: world.epoch, rid: world.resetId, fresh: rapFresh() }));
  ws.send(JSON.stringify({ t: 'rapb', top: rapTop() }));
  ws.send(JSON.stringify({ t: 'monb', top: monTop() }));
  dirty = true;
  ws.on('pong', () => { c.alive = true; });
  ws.on('message', raw => {
    if (c.tokens <= 0) return; // rate limit
    c.tokens--;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const send = (w, o) => { if (w.readyState === 1) w.send(JSON.stringify(o)); };
    if (m.t === 'w') { // street snapshot: relay to nearby players
      const me = c.presence; if (typeof me.id !== 'string' || typeof me.x !== 'number' || raw.length > MAX_FRAME) return;
      const out = JSON.stringify({ t: 'w', id: me.id, d: m.d });
      for (const [w2, c2] of clients) { if (c2 === c) continue; const q = c2.presence; if (typeof q.x === 'number' && Math.hypot(q.x - me.x, q.y - me.y) < NEAR && w2.readyState === 1) w2.send(out); }
      return;
    }
    if (m.t === 'ev') { // event to one player (shot their NPC, jacked their car)
      if (typeof m.to !== 'string' || raw.length > 512 || typeof c.presence.id !== 'string') return;
      if (m.d && m.d.k === 'pvp') { // PvP hit: cap damage, rate and range
        const now = Date.now(); c.pvp = (c.pvp || []).filter(t => now - t < 1000); if (c.pvp.length >= 20) return; c.pvp.push(now);
        const dmg = +m.d.dmg; if (!(dmg >= 0 && dmg <= 260)) return;
        let ok = false; for (const c2 of clients.values()) if (c2.presence.id === m.to && typeof c2.presence.x === 'number' && typeof c.presence.x === 'number' && Math.hypot(c2.presence.x - c.presence.x, c2.presence.y - c.presence.y) < 700) ok = true;
        if (!ok) return;
      }
      for (const [w2, c2] of clients) if (c2.presence.id === m.to) send(w2, { t: 'ev', id: c.presence.id, d: m.d });
      return;
    }
    if (m.t === 'tf') { // a hood changed hands
      const k = +m.k; if (!Number.isInteger(k) || k < 0 || k > 5000 || !turfOK(m.o)) return;
      const now = Date.now(); c.tfs = (c.tfs || []).filter(t => now - t < 60000); if (c.tfs.length >= 6) return; c.tfs.push(now); // a capture takes time: no mass repaints
      world.turf[k] = m.o; world.seeded = true; world.fresh = false; saveWorld();
      for (const [w2, c2] of clients) if (c2 !== c) send(w2, { t: 'tf', k, o: m.o });
      return;
    }
    if (m.t === 'tfr') { // restore after a restart: a player's last known map, newest copy wins
      const t = +m.ts; if (!rapFresh() || !Array.isArray(m.d) || m.d.length > 5000 || !(t > world.restoreT) || t > Date.now() + 60000 || t < Date.now() - 30 * 864e5) { if (world.seeded) send(ws, { t: 'tfall', turf: world.turf }); return; }
      const turf = {}; m.d.forEach((o, k) => { if (turfOK(o)) turf[k] = o; });
      world.turf = turf; world.seeded = true; world.restoreT = t; saveWorld(); console.log('[world] map restored from a player (' + new Date(t).toISOString() + ')');
      for (const w2 of clients.keys()) send(w2, { t: 'tfall', turf });
      return;
    }
    if (m.t === 'tfa') { // first player ever seeds the turf map
      if (world.seeded || !Array.isArray(m.d) || m.d.length > 5000) return;
      const turf = {}; m.d.forEach((o, k) => { if (turfOK(o)) turf[k] = o; });
      world.turf = turf; world.seeded = true; saveWorld();
      for (const [w2, c2] of clients) if (c2 !== c) send(w2, { t: 'tfall', turf });
      return;
    }
    if (m.t === 'rf') { // report my music fame for the global board (once every 10s at most)
      const now = Date.now(), f = Math.round(+m.f); if (!(f >= 0 && f <= 5e7) || now - (c.rfT || 0) < 5000 || typeof c.presence.n !== 'string') return;
      c.rfT = now; const e = rapEntry(c.presence.n); if (!e) return; e.n = c.presence.n; e.f = Math.min(FAME_MAX, f); saveWorld(); rapBoard(); return;
    }
    if (m.t === 'mf') { // report my money (cash + bank + stash) for the money board
      const now = Date.now(), v = Math.round(+m.m); if (!(v >= 0 && v <= 1e12) || now - (c.mfT || 0) < 5000 || typeof c.presence.n !== 'string') return;
      const k = rapKey(c.presence.n); if (!k) return; c.mfT = now;
      const e = world.money[k] || (world.money[k] = { n: c.presence.n.slice(0, 14), m: 0 }); e.n = c.presence.n.slice(0, 14);
      if (e.m === v) return; e.m = v; e.t = now; saveWorld(); monBoard(); return;
    }
    if (m.t === 'rch') { // challenge someone to a ranked battle
      if (typeof m.to !== 'string' || typeof c.presence.id !== 'string' || c.presence.id === m.to) return;
      const now = Date.now(); if (now - (c.rchT || 0) < 4000) return; c.rchT = now;
      for (const [w2, c2] of clients) if (c2.presence.id === m.to) { c.chal = { to: m.to, t: now }; send(w2, { t: 'rch', id: c.presence.id, n: c.presence.n, f: (rapEntry(c.presence.n) || {}).f || 0 }); return; }
      send(ws, { t: 'rno', why: 'gone' }); return;
    }
    if (m.t === 'rans') { // accept or decline a challenge
      if (typeof m.id !== 'string' || typeof c.presence.id !== 'string') return;
      let wa = null, ca = null; for (const [w2, c2] of clients) if (c2.presence.id === m.id) { wa = w2; ca = c2; }
      if (!ca || !ca.chal || ca.chal.to !== c.presence.id || Date.now() - ca.chal.t > 60000) return send(ws, { t: 'rno', why: 'expired' });
      ca.chal = null;
      if (!m.ok) return send(wa, { t: 'rno', why: 'declined', n: c.presence.n });
      for (const b of battles.values()) if ([b.a, b.b].some(x => x === ca || x === c)) return send(ws, { t: 'rno', why: 'busy' });
      const id = 'b' + (++bseq), bpm = 124 + Math.floor(Math.random() * 6) * 4, n = 35, half = .35; // ranked: 35 bars, fast
      const b = { id, a: ca, b: c, wa, wb: ws, an: ca.presence.n, bn: c.presence.n, sa: null, sb: null, t: Date.now() };
      battles.set(id, b);
      const seed = Math.floor(Math.random() * 2 ** 31);
      send(wa, { t: 'rgo', bid: id, vs: b.bn, vid: c.presence.id, bpm, n, half, seed }); send(ws, { t: 'rgo', bid: id, vs: b.an, vid: ca.presence.id, bpm, n, half, seed });
      b.timer = setTimeout(() => rapEnd(b), 120000); return;
    }
    if (m.t === 'rsc') { // my score for a ranked battle
      const b = battles.get(m.bid), sc = +m.sc; if (!b || !(sc >= 0 && sc <= 1)) return;
      if (b.a === c && b.sa == null) b.sa = sc; else if (b.b === c && b.sb == null) b.sb = sc; else return;
      if (b.sa != null && b.sb != null) rapEnd(b); return;
    }
    if (m.t !== 'p' || typeof m.d !== 'object' || Array.isArray(m.d)) return;
    const next = { ...c.presence };
    for (const [k, v] of Object.entries(m.d)) {
      if (!/^[a-z]{1,4}$/.test(k)) continue;
      if (v === null) delete next[k]; else next[k] = v;
    }
    // stamp a chat line only when this message actually carries one (otherwise every move re-sent the old line)
    if ('say' in m.d) { if (next.say && typeof next.say === 'object') next.say = { t: Date.now(), m: cleanChat(next.say.m || '') }; else delete next.say; }
    if (typeof next.n === 'string') next.n = cleanChat(next.n).slice(0, 14);
    if (typeof next.id === 'string') next.id = next.id.slice(0, 16);
    if (JSON.stringify(next).length > MAX_MSG) return;
    c.presence = next; dirty = true;
  });
  ws.on('close', () => { clients.delete(ws); dirty = true; for (const b of battles.values()) { if (b.a !== c && b.b !== c) continue; const me = b.a === c ? 'sa' : 'sb', op = me === 'sa' ? 'sb' : 'sa'; b[me] = 0; if (b[op] == null) b[op] = 0.01; rapEnd(b); } });
});

// restores are only taken right after a restart that lost the map, before anyone captures a hood
function rapFresh() { return !!world.fresh; } // stays open until a real capture, however long nobody is online
function rapBoard() { const out = JSON.stringify({ t: 'rapb', top: rapTop() }); for (const ws of clients.keys()) if (ws.readyState === 1) ws.send(out); }
// settle a battle: higher score wins; a no-show scores 0. Winner takes fame from the loser.
function rapEnd(b) {
  if (!battles.has(b.id)) return; battles.delete(b.id); clearTimeout(b.timer);
  const sa = b.sa == null ? 0 : b.sa, sb = b.sb == null ? 0 : b.sb;
  const send = (w, o) => { if (w.readyState === 1) w.send(JSON.stringify(o)); };
  if (b.sa == null && b.sb == null) { send(b.wa, { t: 'rres', bid: b.id, res: 'void' }); send(b.wb, { t: 'rres', bid: b.id, res: 'void' }); return; }
  const ea = rapEntry(b.an), eb = rapEntry(b.bn);
  if (Math.abs(sa - sb) < 0.005) { send(b.wa, { t: 'rres', bid: b.id, res: 'tie', me: sa, op: sb, vs: b.bn, gain: 0 }); send(b.wb, { t: 'rres', bid: b.id, res: 'tie', me: sb, op: sa, vs: b.an, gain: 0 }); return; }
  const aWon = sa > sb, ew = aWon ? ea : eb, el = aWon ? eb : ea;
  const lf = el ? el.f : 0, gain = Math.max(0, Math.min(5000, 15 + Math.round(lf * 0.08), FAME_MAX - (ew ? ew.f : 0))), loss = Math.min(lf, Math.round(lf * 0.04));
  if (ew) { ew.w++; ew.f = Math.min(FAME_MAX, ew.f + gain); } if (el) { el.l++; el.f = Math.max(0, el.f - loss); }
  saveWorld();
  send(b.wa, { t: 'rres', bid: b.id, res: aWon ? 'win' : 'loss', me: sa, op: sb, vs: b.bn, gain: aWon ? gain : -loss, f: (ea || {}).f });
  send(b.wb, { t: 'rres', bid: b.id, res: aWon ? 'loss' : 'win', me: sb, op: sa, vs: b.an, gain: aWon ? -loss : gain, f: (eb || {}).f });
  rapBoard();
}
// refill rate-limit tokens (about 20 messages/s per player)
setInterval(() => { for (const c of clients.values()) c.tokens = Math.min(60, c.tokens + 3); }, 100);
// broadcast snapshot at most 10x/s when something changed
setInterval(() => {
  if (!dirty) return; dirty = false;
  const all = [...clients.values()].map(c => ({ peer: c.peer, presence: c.presence }));
  for (const [ws, c] of clients) {
    if (ws.readyState !== 1) continue;
    ws.send(JSON.stringify({ t: 'peers', peers: all.filter(p => p.peer !== c.peer) }));
  }
}, 100);
// keep everyone's clock in step
setInterval(() => { const out = JSON.stringify({ t: 'clk', now: Date.now() }); for (const ws of clients.keys()) if (ws.readyState === 1) ws.send(out); }, 20000);
// drop dead connections
setInterval(() => {
  for (const [ws, c] of clients) { if (!c.alive) { ws.terminate(); clients.delete(ws); dirty = true; continue; } c.alive = false; try { ws.ping(); } catch {} }
}, 15000);

Promise.race([worldReady, new Promise(r => setTimeout(r, 15000))]).then(() => server.listen(PORT, () => console.log(`Boro Kings server on http://localhost:${PORT}`)));
module.exports = { cleanChat };
