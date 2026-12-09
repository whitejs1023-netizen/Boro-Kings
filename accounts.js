// Boro Kings accounts + cloud saves.
// Players sign up with a username and password. Passwords are never stored:
// only a salted scrypt hash is kept. Each account has 4 story slots (s1-s4),
// 1 online slot, and a "vault" for story <-> online transfers.
//
// Where the data lives:
//   DATABASE_URL set (a free Neon Postgres, see README) -> Postgres, survives redeploys.
//   DATABASE_URL not set -> accounts.json next to this file. Fine on your own computer,
//   but on Render's free plan that file is WIPED on every redeploy.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SLOTS = new Set(['s1', 's2', 's3', 's4', 'online', 'vault']);
const MAX_SAVE = 4 * 1024 * 1024;      // one save, as JSON text
const MAX_BODY = MAX_SAVE + 8192;
const SESSION_DAYS = 120;
const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;

// ---------- password hashing (scrypt, built into Node) ----------
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
function hashPass(pass) {
  return new Promise((res, rej) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(pass, salt, 64, SCRYPT, (err, key) => err ? rej(err) : res(`scrypt$${salt.toString('hex')}$${key.toString('hex')}`));
  });
}
function checkPass(pass, stored) {
  return new Promise(res => {
    const [kind, saltHex, keyHex] = String(stored || '').split('$');
    if (kind !== 'scrypt' || !saltHex || !keyHex) return res(false);
    crypto.scrypt(pass, Buffer.from(saltHex, 'hex'), 64, SCRYPT, (err, key) => {
      if (err) return res(false);
      const want = Buffer.from(keyHex, 'hex');
      res(want.length === key.length && crypto.timingSafeEqual(want, key));
    });
  });
}
// a real hash to compare against when the username doesn't exist, so a wrong
// username takes as long as a wrong password
let DUMMY = null; hashPass('not-a-real-password').then(h => { DUMMY = h; });
const sha = t => crypto.createHash('sha256').update(t).digest('hex');

// ---------- storage: Postgres ----------
function pgStore(url) {
  const { Pool } = require('pg');
  const local = /localhost|127\.0\.0\.1/.test(url);
  const pool = new Pool({ connectionString: url, max: 5, ssl: local ? false : { rejectUnauthorized: false } });
  pool.on('error', e => console.error('[db]', e.message));
  const q = (sql, args) => pool.query(sql, args);
  const ready = q(`
    CREATE TABLE IF NOT EXISTS bk_users (id SERIAL PRIMARY KEY, name TEXT UNIQUE NOT NULL, display TEXT NOT NULL, hash TEXT NOT NULL, created TIMESTAMPTZ DEFAULT now());
    CREATE TABLE IF NOT EXISTS bk_sessions (tok TEXT PRIMARY KEY, uid INT NOT NULL REFERENCES bk_users(id) ON DELETE CASCADE, exp TIMESTAMPTZ NOT NULL);
    CREATE TABLE IF NOT EXISTS bk_saves (uid INT NOT NULL REFERENCES bk_users(id) ON DELETE CASCADE, slot TEXT NOT NULL, data TEXT NOT NULL, meta TEXT, updated TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (uid, slot));
  `).then(() => console.log('[accounts] using Postgres'));
  ready.catch(e => console.error('[accounts] database setup failed:', e.message));
  const go = async () => { await ready; };
  return {
    kind: 'postgres',
    async addUser(name, display, hash) {
      await go();
      try { const r = await q('INSERT INTO bk_users (name, display, hash) VALUES ($1,$2,$3) RETURNING id', [name, display, hash]); return r.rows[0].id; }
      catch (e) { if (e.code === '23505') return null; throw e; }
    },
    async getUser(name) { await go(); const r = await q('SELECT id, display, hash FROM bk_users WHERE name=$1', [name]); return r.rows[0] || null; },
    async addSession(tok, uid, exp) { await go(); await q('INSERT INTO bk_sessions (tok, uid, exp) VALUES ($1,$2,$3)', [tok, uid, new Date(exp)]); },
    async getSession(tok) {
      await go();
      const r = await q('SELECT s.uid, u.display, s.exp FROM bk_sessions s JOIN bk_users u ON u.id=s.uid WHERE s.tok=$1', [tok]);
      const row = r.rows[0]; if (!row) return null;
      if (new Date(row.exp).getTime() < Date.now()) { await q('DELETE FROM bk_sessions WHERE tok=$1', [tok]); return null; }
      return { uid: row.uid, display: row.display };
    },
    async delSession(tok) { await go(); await q('DELETE FROM bk_sessions WHERE tok=$1', [tok]); },
    async listSaves(uid) { await go(); const r = await q('SELECT slot, meta, updated, length(data) AS size FROM bk_saves WHERE uid=$1', [uid]); return r.rows.map(x => ({ slot: x.slot, meta: x.meta, updated: new Date(x.updated).getTime(), size: +x.size })); },
    async getSave(uid, slot) { await go(); const r = await q('SELECT data, meta, updated FROM bk_saves WHERE uid=$1 AND slot=$2', [uid, slot]); const x = r.rows[0]; return x ? { data: x.data, meta: x.meta, updated: new Date(x.updated).getTime() } : null; },
    async putSave(uid, slot, data, meta) {
      await go();
      const r = await q(`INSERT INTO bk_saves (uid, slot, data, meta, updated) VALUES ($1,$2,$3,$4,now())
        ON CONFLICT (uid, slot) DO UPDATE SET data=EXCLUDED.data, meta=EXCLUDED.meta, updated=now() RETURNING updated`, [uid, slot, data, meta]);
      return new Date(r.rows[0].updated).getTime();
    },
    async delSave(uid, slot) { await go(); await q('DELETE FROM bk_saves WHERE uid=$1 AND slot=$2', [uid, slot]); },
    async cleanup() { await go(); await q('DELETE FROM bk_sessions WHERE exp < now()'); },
  };
}

// ---------- storage: local JSON file (no database set) ----------
function fileStore(file) {
  let db = { users: {}, sessions: {}, saves: {}, next: 1 };
  try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); if (d && d.users) db = d; } catch {}
  let t = null;
  const persist = () => { clearTimeout(t); t = setTimeout(() => fs.writeFile(file, JSON.stringify(db), () => {}), 500); };
  console.warn('[accounts] DATABASE_URL is not set: accounts are kept in ' + path.basename(file) + '. On Render free this file is wiped on every redeploy. Set DATABASE_URL (see README).');
  const byId = id => Object.values(db.users).find(u => u.id === id);
  return {
    kind: 'file',
    async addUser(name, display, hash) { if (db.users[name]) return null; const id = db.next++; db.users[name] = { id, display, hash, created: Date.now() }; persist(); return id; },
    async getUser(name) { return db.users[name] || null; },
    async addSession(tok, uid, exp) { db.sessions[tok] = { uid, exp }; persist(); },
    async getSession(tok) { const s = db.sessions[tok]; if (!s) return null; if (s.exp < Date.now()) { delete db.sessions[tok]; persist(); return null; } const u = byId(s.uid); return u ? { uid: s.uid, display: u.display } : null; },
    async delSession(tok) { delete db.sessions[tok]; persist(); },
    async listSaves(uid) { const m = db.saves[uid] || {}; return Object.entries(m).map(([slot, x]) => ({ slot, meta: x.meta, updated: x.updated, size: x.data.length })); },
    async getSave(uid, slot) { const x = (db.saves[uid] || {})[slot]; return x ? { data: x.data, meta: x.meta, updated: x.updated } : null; },
    async putSave(uid, slot, data, meta) { (db.saves[uid] = db.saves[uid] || {})[slot] = { data, meta, updated: Date.now() }; persist(); return db.saves[uid][slot].updated; },
    async delSave(uid, slot) { if (db.saves[uid]) delete db.saves[uid][slot]; persist(); },
    async cleanup() { const now = Date.now(); for (const [k, s] of Object.entries(db.sessions)) if (s.exp < now) delete db.sessions[k]; persist(); },
  };
}

// ---------- HTTP helpers ----------
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too big'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('bad json'), { code: 400 })); } });
    req.on('error', reject);
  });
}
// simple per-IP limiter for signup/login (stops password guessing)
const hits = new Map();
function limited(ip, max, ms) {
  const now = Date.now(), h = hits.get(ip) || { n: 0, t: now };
  if (now - h.t > ms) { h.n = 0; h.t = now; }
  h.n++; hits.set(ip, h); return h.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (now - h.t > 3600e3) hits.delete(k); }, 600e3).unref();
const ipOf = req => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
const cleanMeta = m => { try { const s = JSON.stringify(m && typeof m === 'object' ? m : {}); return s.length <= 600 ? s : '{}'; } catch { return '{}'; } };

function createAccounts(opts = {}) {
  const url = opts.databaseUrl !== undefined ? opts.databaseUrl : process.env.DATABASE_URL;
  const store = url ? pgStore(url) : fileStore(opts.file || process.env.ACCOUNTS_FILE || path.join(__dirname, 'accounts.json'));
  setInterval(() => store.cleanup().catch(() => {}), 6 * 3600e3).unref();

  async function newSession(uid) {
    const tok = crypto.randomBytes(32).toString('hex');
    await store.addSession(sha(tok), uid, Date.now() + SESSION_DAYS * 86400e3);
    return tok;
  }
  async function auth(req) {
    const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
    return m ? store.getSession(sha(m[1])) : null;
  }

  // returns true if it handled the request
  async function handle(req, res) {
    const url = req.url.split('?')[0];
    if (!url.startsWith('/api/')) return false;
    // the game page can be opened from another address (e.g. a test copy); allow it to call the API
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return true; }
    try {
      if (url === '/api/signup' || url === '/api/login') {
        if (req.method !== 'POST') return json(res, 405, { error: 'POST only' }), true;
        if (limited(ipOf(req) + url, url === '/api/signup' ? 8 : 20, 15 * 60e3)) return json(res, 429, { error: 'Too many tries. Wait 15 minutes and try again.' }), true;
        const b = await readBody(req, 4096);
        const display = String(b.user || '').trim(), pass = String(b.pass || '');
        const name = display.toLowerCase();
        if (url === '/api/signup') {
          if (!NAME_RE.test(display)) return json(res, 400, { error: 'Username: 3 to 16 letters, numbers or _' }), true;
          if (pass.length < 6 || pass.length > 128) return json(res, 400, { error: 'Password must be at least 6 characters.' }), true;
          if (pass.toLowerCase() === name) return json(res, 400, { error: "Password can't be the same as your username." }), true;
          const id = await store.addUser(name, display, await hashPass(pass));
          if (!id) return json(res, 409, { error: 'That username is taken.' }), true;
          return json(res, 200, { token: await newSession(id), user: display }), true;
        }
        const u = NAME_RE.test(display) ? await store.getUser(name) : null;
        const ok = await checkPass(pass, u ? u.hash : DUMMY);
        if (!u || !ok) return json(res, 401, { error: 'Wrong username or password.' }), true;
        return json(res, 200, { token: await newSession(u.id), user: u.display }), true;
      }

      const me = await auth(req);
      if (!me) return json(res, 401, { error: 'Please log in again.' }), true;
      const m = /^\/api\/save\/([a-z0-9]+)$/.exec(url);

      if (url === '/api/me') return json(res, 200, { user: me.display }), true;
      if (url === '/api/logout' && req.method === 'POST') {
        const t = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
        if (t) await store.delSession(sha(t[1]));
        return json(res, 200, { ok: true }), true;
      }
      if (url === '/api/saves' && req.method === 'GET') {
        const list = await store.listSaves(me.uid), out = {};
        for (const x of list) { let meta = {}; try { meta = JSON.parse(x.meta || '{}'); } catch {} out[x.slot] = { meta, updated: x.updated, size: x.size }; }
        return json(res, 200, { user: me.display, slots: out }), true;
      }
      if (m && SLOTS.has(m[1])) {
        const slot = m[1];
        if (req.method === 'GET') { const s = await store.getSave(me.uid, slot); return json(res, 200, s ? { data: s.data, updated: s.updated } : { data: null }), true; }
        if (req.method === 'PUT') {
          const b = await readBody(req, MAX_BODY);
          if (typeof b.data !== 'string' || !b.data.length) return json(res, 400, { error: 'No save data.' }), true;
          if (b.data.length > MAX_SAVE) return json(res, 413, { error: 'Save is too big.' }), true;
          try { JSON.parse(b.data); } catch { return json(res, 400, { error: 'Save data is broken.' }), true; }
          const updated = await store.putSave(me.uid, slot, b.data, cleanMeta(b.meta));
          return json(res, 200, { ok: true, updated }), true;
        }
        if (req.method === 'DELETE') { await store.delSave(me.uid, slot); return json(res, 200, { ok: true }), true; }
      }
      return json(res, 404, { error: 'Not found' }), true;
    } catch (e) {
      if (e && (e.code === 413 || e.code === 400)) return json(res, e.code, { error: e.code === 413 ? 'Too big.' : 'Bad request.' }), true;
      console.error('[accounts]', e);
      return json(res, 500, { error: 'Server problem. Your game is still saved on this device; try again soon.' }), true;
    }
  }
  return { handle, kind: store.kind };
}

module.exports = { createAccounts, hashPass, checkPass };
