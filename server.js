// Hyperhaul — self-hosted server. Node 22+, no npm dependencies.
// Stores every record as a JSON document in one SQLite file (DATA_DIR/ledger.db).
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const INITIAL_PASSWORD = process.env.APP_PASSWORD || '';        // used only until a password is set in Settings
const RESET_PASSWORD = process.env.APP_PASSWORD_RESET || '';    // forgot it? set this, restart, sign in, then remove it
const PUBLIC = path.join(__dirname, 'public');
const SESSION_DAYS = 90;
const COOKIE = 'hh_session';

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'ledger.db'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS docs(path TEXT PRIMARY KEY, coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS docs_coll ON docs(coll);
CREATE TABLE IF NOT EXISTS auth(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, created INTEGER NOT NULL, expires INTEGER NOT NULL, agent TEXT);
CREATE TABLE IF NOT EXISTS blobs(id TEXT PRIMARY KEY, type TEXT NOT NULL, size INTEGER NOT NULL, created INTEGER NOT NULL);`);
// Receipt photos and PDFs are plain files in DATA_DIR/receipts, listed in the blobs table.
const BLOB_DIR = path.join(DATA_DIR, 'receipts');
fs.mkdirSync(BLOB_DIR, { recursive: true });
const BLOB_TYPES = { 'image/webp': '.webp', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/heic': '.heic', 'image/heif': '.heif', 'image/gif': '.gif', 'application/pdf': '.pdf' };
const BLOB_MAX = 20 * 1024 * 1024;
const blobFile = (id, type) => path.join(BLOB_DIR, id + (BLOB_TYPES[type] || ''));
function readRaw(req, max) {
  return new Promise((ok, bad) => { let n = 0; const c = []; req.on('data', d => { n += d.length; if (n > max) { bad(Object.assign(new Error('too large'), { tooLarge: true })); req.destroy(); } else c.push(d); }); req.on('end', () => ok(Buffer.concat(c))); req.on('error', bad); });
}

const SEG = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;
function split(p, wantDoc) {
  if (typeof p !== 'string' || p.length > 1000) return null;
  const s = p.split('/');
  if (s.length > 16 || !s.every(x => SEG.test(x) && x !== '.' && x !== '..')) return null;
  if (wantDoc ? s.length % 2 : !(s.length % 2)) return null;
  return wantDoc ? { coll: s.slice(0, -1).join('/'), id: s[s.length - 1] } : { coll: p };
}

const q = {
  get: db.prepare('SELECT data FROM docs WHERE path=?'),
  list: db.prepare('SELECT id, data FROM docs WHERE coll=? ORDER BY id'),
  put: db.prepare('INSERT INTO docs(path,coll,id,data,updated) VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET data=excluded.data, updated=excluded.updated'),
  del: db.prepare('DELETE FROM docs WHERE path=?'),
  count: db.prepare('SELECT COUNT(*) AS n FROM docs'),
  all: db.prepare('SELECT path, data FROM docs ORDER BY path'),
  authGet: db.prepare('SELECT value FROM auth WHERE key=?'),
  authSet: db.prepare('INSERT INTO auth(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
  authDel: db.prepare('DELETE FROM auth WHERE key=?'),
  sesGet: db.prepare('SELECT token, expires FROM sessions WHERE token=?'),
  sesAdd: db.prepare('INSERT INTO sessions(token,created,expires,agent) VALUES(?,?,?,?)'),
  sesTouch: db.prepare('UPDATE sessions SET expires=? WHERE token=?'),
  sesDel: db.prepare('DELETE FROM sessions WHERE token=?'),
  sesDelOthers: db.prepare('DELETE FROM sessions WHERE token<>?'),
  sesDelAll: db.prepare('DELETE FROM sessions'),
  sesPurge: db.prepare('DELETE FROM sessions WHERE expires<?'),
  blobPut: db.prepare('INSERT INTO blobs(id,type,size,created) VALUES(?,?,?,?)'),
  blobGet: db.prepare('SELECT id, type, size FROM blobs WHERE id=?'),
  blobAll: db.prepare('SELECT id, type, size, created FROM blobs ORDER BY created DESC'),
  blobDel: db.prepare('DELETE FROM blobs WHERE id=?'),
};

// First start: load the seed (your starting records) if one is present.
if (q.count.get().n === 0) {
  const seedFile = [path.join(DATA_DIR, 'seed.json'), path.join(__dirname, 'seed.json')].find(f => fs.existsSync(f)) || '';
  if (seedFile) {
    const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
    db.exec('BEGIN');
    for (const [p, data] of Object.entries(seed)) { const s = split(p, true); if (s) q.put.run(p, s.coll, s.id, JSON.stringify(data), Date.now()); }
    db.exec('COMMIT');
    console.log(`Seeded ${Object.keys(seed).length} records.`);
  }
}

/* ---------- password & sessions ---------- */
function hashPw(pw) { const salt = crypto.randomBytes(16); const h = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }); return `scrypt$${salt.toString('hex')}$${h.toString('hex')}`; }
function checkPw(pw, stored) {
  const [alg, s, h] = String(stored).split('$'); if (alg !== 'scrypt' || !s || !h) return false;
  const want = Buffer.from(h, 'hex'), got = crypto.scryptSync(String(pw), Buffer.from(s, 'hex'), want.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(want, got);
}
const pwHash = () => q.authGet.get('password')?.value || '';
function setPw(pw) { if (pw) q.authSet.run('password', hashPw(pw)); else q.authDel.run('password'); }
if (RESET_PASSWORD) { setPw(RESET_PASSWORD); q.sesDelAll.run(); console.log('Password reset from APP_PASSWORD_RESET. Remove that setting and restart.'); }
else if (!pwHash() && INITIAL_PASSWORD && !q.authGet.get('password_cleared')) { setPw(INITIAL_PASSWORD); console.log('Password set from APP_PASSWORD.'); }

const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(x => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const isHttps = req => req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
function sessionOf(req) {
  const t = cookies(req)[COOKIE]; if (!t || !/^[a-f0-9]{64}$/.test(t)) return null;
  const s = q.sesGet.get(t); if (!s || s.expires < Date.now()) return null;
  if (s.expires - Date.now() < (SESSION_DAYS - 1) * 864e5) q.sesTouch.run(Date.now() + SESSION_DAYS * 864e5, t); // rolling
  return t;
}
function newSession(req, res) {
  const t = crypto.randomBytes(32).toString('hex');
  q.sesAdd.run(t, Date.now(), Date.now() + SESSION_DAYS * 864e5, String(req.headers['user-agent'] || '').slice(0, 200));
  res.setHeader('Set-Cookie', `${COOKIE}=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${isHttps(req) ? '; Secure' : ''}`);
  return t;
}
const clearCookie = (req, res) => res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps(req) ? '; Secure' : ''}`);
setInterval(() => q.sesPurge.run(Date.now()), 6 * 3600e3).unref();

// Slow down guessing: 8 wrong passwords per address per 15 minutes.
const fails = new Map();
const ipOf = req => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
function limited(ip) { const f = fails.get(ip); return f && f.n >= 8 && Date.now() - f.t < 15 * 60e3; }
function failed(ip) { const f = fails.get(ip); if (!f || Date.now() - f.t > 15 * 60e3) fails.set(ip, { n: 1, t: Date.now() }); else f.n++; }

/* ---------- live updates ---------- */
const clients = new Set();
function broadcast(p) { const msg = `data: ${JSON.stringify({ path: p })}\n\n`; for (const c of clients) c.write(msg); }
setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 25000).unref();

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
function readBody(req) {
  return new Promise((ok, bad) => { let n = 0; const c = []; req.on('data', d => { n += d.length; if (n > 300000) { bad(new Error('too large')); req.destroy(); } else c.push(d); }); req.on('end', () => ok(Buffer.concat(c).toString())); req.on('error', bad); });
}
const readJSON = async req => { try { return JSON.parse(await readBody(req) || '{}'); } catch { return {}; } };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const OPEN_FILES = new Set(['/login.html', '/icon.svg', '/icon.png', '/icon-192.png', '/icon-maskable.png', '/apple-touch-icon.png', '/manifest.webmanifest']);

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.searchParams.get('p'), route = url.pathname;
    const needPw = !!pwHash(), ses = needPw ? sessionOf(req) : null, ok = !needPw || !!ses;
    // Only same-origin pages may change data (blocks cross-site form posts).
    if (req.method !== 'GET' && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(res, 403, { error: 'cross-origin' });

    /* public routes */
    if (route === '/api/health') return send(res, 200, { ok: true });
    if (route === '/api/auth') return send(res, 200, { required: needPw, signedIn: ok });
    if (route === '/api/login' && req.method === 'POST') {
      const ip = ipOf(req);
      if (limited(ip)) return send(res, 429, { error: 'Too many tries. Wait 15 minutes and try again.' });
      const { password } = await readJSON(req);
      if (!needPw) { return send(res, 200, { ok: true }); }
      if (!password || !checkPw(password, pwHash())) { failed(ip); await new Promise(r => setTimeout(r, 600)); return send(res, 401, { error: 'That password isn\'t right.' }); }
      fails.delete(ip); newSession(req, res); return send(res, 200, { ok: true });
    }
    if (route === '/api/logout' && req.method === 'POST') { if (ses) q.sesDel.run(ses); clearCookie(req, res); return send(res, 200, { ok: true }); }
    if (req.method === 'GET' && route === '/apple-touch-icon-precomposed.png') return send(res, 200, fs.readFileSync(path.join(PUBLIC, 'apple-touch-icon.png')), 'image/png');
    if (req.method === 'GET' && OPEN_FILES.has(route)) return send(res, 200, fs.readFileSync(path.join(PUBLIC, route)), TYPES[path.extname(route)]);

    /* everything else needs a session when a password is set */
    if (!ok) {
      if (route.startsWith('/api/')) return send(res, 401, { error: 'signed out' });
      res.writeHead(302, { Location: '/login.html', 'Cache-Control': 'no-store' }); return res.end();
    }
    if (route === '/api/password' && req.method === 'POST') {
      const { current, next } = await readJSON(req);
      if (needPw && !checkPw(current || '', pwHash())) { failed(ipOf(req)); return send(res, 401, { error: 'Your current password isn\'t right.' }); }
      if (next && String(next).length < 6) return send(res, 400, { error: 'Use at least 6 characters.' });
      setPw(next || '');
      if (next) { q.authDel.run('password_cleared'); q.sesDelAll.run(); newSession(req, res); }
      else { q.authSet.run('password_cleared', '1'); q.sesDelAll.run(); clearCookie(req, res); }
      return send(res, 200, { ok: true, required: !!next });
    }
    if (route === '/api/logout-others' && req.method === 'POST') { if (ses) q.sesDelOthers.run(ses); return send(res, 200, { ok: true }); }
    if (route === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(': hi\n\n'); clients.add(res); req.on('close', () => clients.delete(res)); return;
    }
    if (route === '/api/collection' && req.method === 'GET') {
      if (!split(p, false)) return send(res, 400, { error: 'bad path' });
      return send(res, 200, q.list.all(p).map(r => ({ id: r.id, data: JSON.parse(r.data) })));
    }
    if (route === '/api/doc') {
      const s = split(p, true); if (!s) return send(res, 400, { error: 'bad path' });
      if (req.method === 'GET') { const r = q.get.get(p); return send(res, 200, r ? { exists: true, data: JSON.parse(r.data) } : { exists: false }); }
      if (req.method === 'PUT') {
        const data = await readJSON(req);
        if (!data || typeof data !== 'object' || Array.isArray(data)) return send(res, 400, { error: 'body must be an object' });
        q.put.run(p, s.coll, s.id, JSON.stringify(data), Date.now()); broadcast(p); return send(res, 200, { ok: true });
      }
      if (req.method === 'DELETE') { q.del.run(p); broadcast(p); return send(res, 200, { ok: true }); }
    }
    if (route === '/api/assets') {
      if (req.method === 'POST') {
        const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (!BLOB_TYPES[type]) return send(res, 400, { error: 'Only photos and PDFs can be saved.' });
        let buf; try { buf = await readRaw(req, BLOB_MAX); } catch (e) { return send(res, 413, { error: 'That file is over 20 MB.' }); }
        if (!buf.length) return send(res, 400, { error: 'empty file' });
        const id = crypto.randomBytes(12).toString('hex');
        fs.writeFileSync(blobFile(id, type), buf);
        q.blobPut.run(id, type, buf.length, Date.now());
        return send(res, 200, { id, url: '/_blob/' + id, sizeBytes: buf.length, contentType: type });
      }
      if (req.method === 'GET') {
        const rows = q.blobAll.all();
        return send(res, 200, { assets: rows.map(b => ({ id: b.id, url: '/_blob/' + b.id, sizeBytes: b.size, contentType: b.type, created: b.created })), usage: { bytes: rows.reduce((a, b) => a + b.size, 0), count: rows.length } });
      }
      if (req.method === 'DELETE') {
        const b = q.blobGet.get(url.searchParams.get('id') || '');
        if (b) { try { fs.unlinkSync(blobFile(b.id, b.type)); } catch {} q.blobDel.run(b.id); }
        return send(res, 200, { ok: true });
      }
    }
    if (route === '/api/ocr' && req.method === 'POST') {
      // Reads the text on a receipt photo with tesseract. The photo is only held in memory for the read.
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!/^image\/(png|jpeg|webp|tiff|bmp|gif)$/.test(type)) return send(res, 400, { error: 'Send a photo.' });
      let buf; try { buf = await readRaw(req, 15 * 1024 * 1024); } catch (e) { return send(res, 413, { error: 'That photo is over 15 MB.' }); }
      const text = await new Promise(ok => {
        let out = '', done = false; const fin = v => { if (!done) { done = true; ok(v); } };
        let p; try { p = spawn('tesseract', ['stdin', 'stdout', '-l', 'eng', '--psm', '4'], { stdio: ['pipe', 'pipe', 'ignore'] }); } catch (e) { return fin(null); }
        const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} fin(null); }, 45000);
        p.on('error', () => { clearTimeout(t); fin(null); });
        p.stdout.on('data', d => { out += d; });
        p.on('close', code => { clearTimeout(t); fin(code === 0 ? out : null); });
        p.stdin.on('error', () => {}); p.stdin.end(buf);
      });
      if (text == null) return send(res, 501, { error: 'Receipt reading is not available on this server.' });
      return send(res, 200, { text: text.slice(0, 20000) });
    }
    if (route.startsWith('/_blob/') && req.method === 'GET') {
      const b = q.blobGet.get(route.slice(7));
      if (!b || !fs.existsSync(blobFile(b.id, b.type))) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': b.type, 'Content-Length': b.size, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox" });
      return fs.createReadStream(blobFile(b.id, b.type)).pipe(res);
    }
    if (route === '/api/backup') {
      const out = {}; for (const r of q.all.all()) out[r.path] = JSON.parse(r.data);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="hyperhaul-backup-${new Date().toISOString().slice(0, 10)}.json"` });
      return res.end(JSON.stringify(out, null, 1));
    }
    if (req.method !== 'GET') return send(res, 405, { error: 'method' });
    if (route === '/login.html') { res.writeHead(302, { Location: '/' }); return res.end(); }
    let f = path.normalize(path.join(PUBLIC, route === '/' ? 'index.html' : route));
    if (!f.startsWith(PUBLIC + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(PUBLIC, 'index.html');
    send(res, 200, fs.readFileSync(f), TYPES[path.extname(f)] || 'application/octet-stream');
  } catch (e) { console.error(e); send(res, 500, { error: 'server error' }); }
}).listen(PORT, () => console.log(`Hyperhaul on http://localhost:${PORT}${pwHash() ? ' (password on)' : ' (no password set)'}`));
