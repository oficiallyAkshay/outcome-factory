// The API process: read the work database and take events. It also serves the web front end when one is set.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';
import { plan } from './router.mjs';

const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.json': 'application/json' };

export function createApi(db, { lanes = [], slots = 1, web = null, token = process.env.OF_TOKEN } = {}) {
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const body = req => new Promise((ok, no) => { let b = ''; req.on('data', d => (b += d)); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(e); } }); });

  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    try {
      if (p.startsWith('/api/')) {
        if (req.method !== 'GET' && token && req.headers.authorization !== `Bearer ${token}`) return json(res, 401, { error: 'token' });
        if (p === '/api/tickets') return json(res, 200, db.tickets());
        if (p.startsWith('/api/tickets/')) {
          const id = decodeURIComponent(p.slice(13));
          const t = db.ticket(id);
          return t ? json(res, 200, { ...t, entries: db.entries(id), runs: db.runs('ticket=?', id) }) : json(res, 404, { error: 'no ticket' });
        }
        if (p === '/api/runs') return json(res, 200, db.runs('1=1 ORDER BY started DESC LIMIT 200'));
        if (p === '/api/lanes') {
          const running = db.runs(`state='running'`);
          return json(res, 200, lanes.map(l => ({ ...l, running: running.filter(r => r.lane === l.id).length })));
        }
        if (p === '/api/next') return json(res, 200, plan(db, lanes, slots).map(x => ({ ticket: x.ticket.id, lane: x.lane })));
        if (p === '/api/events' && req.method === 'POST') {
          const ev = await body(req);
          return json(res, 200, { added: db.addEvent(ev) });
        }
        return json(res, 404, { error: 'no route' });
      }
      if (!web) return json(res, 404, { error: 'no web' });
      const file = normalize(join(web, p === '/' ? 'index.html' : p));
      if (!file.startsWith(web)) return json(res, 403, { error: 'path' });
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
      res.end(data);
    } catch (e) {
      json(res, e.code === 'ENOENT' ? 404 : 500, { error: String(e.message ?? e) });
    }
  });
}
