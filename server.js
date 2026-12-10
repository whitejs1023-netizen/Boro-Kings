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
let world = { turf: {}, seeded: false };
try { const w = JSON.parse(fs.readFileSync(DATA, 'utf8')); if (w && typeof w.turf === 'object') world = { turf: w.turf, seeded: !!w.seeded }; } catch {}
const SETS = new Set(['crips', 'bloods', 'opp', 'solo', 'none']);
// player crews: "c:Name|#rrggbb"
const CREW_RE = /^c:([A-Za-z0-9 .'-]{2,16})\|(#[0-9a-f]{6})$/;
const turfOK = o => typeof o === 'string' && (SETS.has(o) || (CREW_RE.test(o) && !cleanChat(o.match(CREW_RE)[1]).includes('*')));
let saveT = null;
const saveWorld = () => { clearTimeout(saveT); saveT = setTimeout(() => fs.writeFile(DATA, JSON.stringify(world), () => {}), 2000); };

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

// ---------- static files ----------
const accounts = createAccounts();
const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (url.startsWith('/api/')) { await accounts.handle(req, res); return; }
  if (url === '/' || url === '/index.html') {
    fs.readFile(GAME, (err, data) => {
      if (err) { res.writeHead(500); return res.end('Game file missing: upload index.html next to server.js'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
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
  ws.send(JSON.stringify({ t: 'hello', peer: c.peer, now: Date.now(), turf: world.seeded ? world.turf : null }));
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
      world.turf[k] = m.o; world.seeded = true; saveWorld();
      for (const [w2, c2] of clients) if (c2 !== c) send(w2, { t: 'tf', k, o: m.o });
      return;
    }
    if (m.t === 'tfa') { // first player ever seeds the turf map
      if (world.seeded || !Array.isArray(m.d) || m.d.length > 5000) return;
      const turf = {}; m.d.forEach((o, k) => { if (turfOK(o)) turf[k] = o; });
      world = { turf, seeded: true }; saveWorld();
      for (const [w2, c2] of clients) if (c2 !== c) send(w2, { t: 'tfall', turf });
      return;
    }
    if (m.t !== 'p' || typeof m.d !== 'object' || Array.isArray(m.d)) return;
    const next = { ...c.presence };
    for (const [k, v] of Object.entries(m.d)) {
      if (!/^[a-z]{1,4}$/.test(k)) continue;
      if (v === null) delete next[k]; else next[k] = v;
    }
    if (next.say && typeof next.say === 'object') next.say = { t: Date.now(), m: cleanChat(next.say.m || '') };
    if (typeof next.n === 'string') next.n = cleanChat(next.n).slice(0, 14);
    if (typeof next.id === 'string') next.id = next.id.slice(0, 16);
    if (JSON.stringify(next).length > MAX_MSG) return;
    c.presence = next; dirty = true;
  });
  ws.on('close', () => { clients.delete(ws); dirty = true; });
});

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

server.listen(PORT, () => console.log(`Boro Kings server on http://localhost:${PORT}`));
module.exports = { cleanChat };
