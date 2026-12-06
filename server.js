// Hyperhaul — self-hosted server. Node 22+, no npm dependencies.
// Stores every record as a JSON document in one SQLite file (DATA_DIR/ledger.db).
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PASSWORD = process.env.APP_PASSWORD || '';
const PUBLIC = path.join(__dirname, 'public');

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'ledger.db'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS docs(path TEXT PRIMARY KEY, coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS docs_coll ON docs(coll);`);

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
};

// First start: load the bundled seed (your imported 2026 records).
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

// Live updates: Server-Sent Events tell open pages which path changed.
const clients = new Set();
function broadcast(p) { const msg = `data: ${JSON.stringify({ path: p })}\n\n`; for (const c of clients) c.write(msg); }
setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 25000);

function authed(req) {
  if (!PASSWORD) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const pass = Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':');
  const a = Buffer.from(pass), b = Buffer.from(PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
function readBody(req) {
  return new Promise((ok, bad) => { let n = 0; const c = []; req.on('data', d => { n += d.length; if (n > 300000) { bad(new Error('too large')); req.destroy(); } else c.push(d); }); req.on('end', () => ok(Buffer.concat(c).toString())); req.on('error', bad); });
}
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

http.createServer(async (req, res) => {
  try {
    if (!authed(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Hyperhaul"' }); return res.end('Password required'); }
    const url = new URL(req.url, 'http://x');
    const p = url.searchParams.get('p');
    if (url.pathname === '/api/health') return send(res, 200, { ok: true, records: q.count.get().n });
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(': hi\n\n'); clients.add(res); req.on('close', () => clients.delete(res)); return;
    }
    if (url.pathname === '/api/collection' && req.method === 'GET') {
      if (!split(p, false)) return send(res, 400, { error: 'bad path' });
      return send(res, 200, q.list.all(p).map(r => ({ id: r.id, data: JSON.parse(r.data) })));
    }
    if (url.pathname === '/api/doc') {
      const s = split(p, true); if (!s) return send(res, 400, { error: 'bad path' });
      if (req.method === 'GET') { const r = q.get.get(p); return send(res, 200, r ? { exists: true, data: JSON.parse(r.data) } : { exists: false }); }
      if (req.method === 'PUT') {
        const data = JSON.parse(await readBody(req));
        if (!data || typeof data !== 'object' || Array.isArray(data)) return send(res, 400, { error: 'body must be an object' });
        q.put.run(p, s.coll, s.id, JSON.stringify(data), Date.now()); broadcast(p); return send(res, 200, { ok: true });
      }
      if (req.method === 'DELETE') { q.del.run(p); broadcast(p); return send(res, 200, { ok: true }); }
    }
    if (url.pathname === '/api/backup') {
      const out = {}; for (const r of q.all.all()) out[r.path] = JSON.parse(r.data);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="hyperhaul-backup-${new Date().toISOString().slice(0, 10)}.json"` });
      return res.end(JSON.stringify(out, null, 1));
    }
    if (req.method !== 'GET') return send(res, 405, { error: 'method' });
    let f = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname));
    if (!f.startsWith(PUBLIC) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(PUBLIC, 'index.html');
    send(res, 200, fs.readFileSync(f), TYPES[path.extname(f)] || 'application/octet-stream');
  } catch (e) { console.error(e); send(res, 500, { error: 'server error' }); }
}).listen(PORT, () => console.log(`Hyperhaul on http://localhost:${PORT}${PASSWORD ? ' (password on)' : ''}`));
