// The API process: read the work database and take events. It also serves the web front end when one is set.
// Routes live in one table (method, path, handler); docs/openapi.json describes the same table, and a test keeps them equal.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { join, extname, normalize } from 'node:path';
import { plan, explain, explainer, board, usage, outcomeKey } from './router.mjs';
import { layoutOf, saveLanes } from './lanes.mjs';
import { cancelRun } from './runner.mjs';
import { createHooks, trackerHealth } from './intake.mjs';
import { plan as planOutcome } from './planner.mjs';
import { addGoal } from '../adapters/tracker/local.mjs';
import { integrations, httpError } from './integrations.mjs';
import { saveSettings, settingsOf, host as hostNow, recommendSlots } from './settings.mjs';

const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.json': 'application/json' };
// A local front end (a dev server or a desktop app's web view) may call the API from these origins by default.
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;


// ?limit=&offset= on a list. The total goes in the x-total-count header; the body stays a plain array.
function page(url, max) {
  const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : max;
  const offset = Number(url.searchParams.get('offset') ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw httpError(400, 'limit must be 1 to 1000');
  if (!Number.isInteger(offset) || offset < 0) throw httpError(400, 'offset must be 0 or more');
  return { limit, offset };
}

// Watch the database for changed tickets, runs and steps; the tick may write from another process, so read, do not hook.
function createWatcher(db, every) {
  const q = sql => db.raw.prepare(sql);
  const sources = [
    { event: 'ticket', at: 'updated', key: r => `${r.id}`, sql: q('SELECT * FROM tickets WHERE updated >= ? ORDER BY updated'),
      top: q('SELECT max(updated) m FROM tickets'), shape: r => ({ ...r, blockers: JSON.parse(r.blockers) }) },
    { event: 'run', at: 'changed', key: r => `${r.id}:${r.state}`, sql: q('SELECT *, max(started, coalesce(ended, 0)) changed FROM runs WHERE max(started, coalesce(ended, 0)) >= ? ORDER BY changed'),
      top: q('SELECT max(max(started, coalesce(ended, 0))) m FROM runs'), shape: ({ changed, ...r }) => r },
    { event: 'step', at: 'at', key: r => `${r.run}/${r.id}:${r.state}:${r.attempts}`, sql: q('SELECT * FROM steps WHERE at >= ? ORDER BY at'),
      top: q('SELECT max(at) m FROM steps'), shape: r => ({ ...r, output: r.output ? JSON.parse(r.output) : null }) },
  ];
  const clients = new Set();
  let timer = null;
  let n = 0;
  const send = (res, event, data) => res.write(`id: ${++n}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  function poll() {
    for (const s of sources) {
      const rows = s.sql.all(s.mark);
      const seen = new Set();
      for (const r of rows) {
        const sig = `${s.key(r)}@${r[s.at]}`;
        seen.add(sig);
        if (s.last.has(sig)) continue; // same millisecond as the mark, sent last time
        for (const c of clients) send(c, s.event, s.shape(r));
      }
      if (rows.length) { s.mark = rows.at(-1)[s.at]; s.last = new Set([...seen].filter(x => x.endsWith(`@${s.mark}`))); }
    }
  }
  return {
    add(res) {
      if (!timer) {
        // start at the newest row so nothing old is replayed
        for (const s of sources) {
          s.mark = s.top.get().m ?? 0;
          s.last = new Set(s.sql.all(s.mark).map(r => `${s.key(r)}@${r[s.at]}`));
        }
        timer = setInterval(() => { try { poll(); } catch { /* a busy database; try again next time */ } }, every);
      }
      clients.add(res);
      const beat = setInterval(() => res.write(': beat\n\n'), 15_000);
      res.on('close', () => {
        clearInterval(beat);
        clients.delete(res);
        if (!clients.size) { clearInterval(timer); timer = null; }
      });
    },
    close() { for (const c of clients) c.end(); },
  };
}

// The name a person knows this computer by: the macOS computer name, else the host name without its .local ending.
export function machineName() {
  if (process.platform === 'darwin') {
    try { const n = execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000 }).trim(); if (n) return n; } catch {}
  }
  return hostname().replace(/\.local$/, '') || 'this computer';
}

export function createApi(db, { lanes = [], slots = 1, pools = [], configFile = null, web = null, token = process.env.OF_TOKEN, cors = [], streamEvery = 1000, hooks: hookOpts, repos = null, agent = null, jobs = [], tools = null, machine = machineName(), settings = {}, host = hostNow } = {}) {
  let S = settingsOf(settings);
  tools ??= integrations({ chosen: () => S.companions });
  const hooks = createHooks(db, hookOpts); // signed webhooks; they carry their own signature, not the token
  const json = (res, code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
  const body = req => new Promise((ok, no) => { let b = ''; req.on('data', d => (b += d)); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch { no(httpError(400, 'body is not JSON')); } }); });
  const watcher = createWatcher(db, streamEvery);
  // The lanes and pools this API reads; PUT /api/lanes and a config reload replace them.
  let L = layoutOf(lanes, slots, pools);
  const laneView = () => {
    const used = usage(db, L);
    return { key: L.key, lanes: L.lanes.map(l => ({ id: l.id, values: l.catchAll ? [] : [...(l.values ?? [])], slots: l.slots, used: used[l.id] ?? 0, ...(l.catchAll ? { catchAll: true } : {}) })),
      pools: L.pools.map(p => ({ id: p.id, jobs: [...p.jobs], slots: p.slots, used: used[p.id] ?? 0 })) };
  };
  // Every ticket carries explain, its waiting reason. An outcome ticket (a goal: its own outcome, or a parent with
  // no parent) also carries its lane, wave and order: its position from 0 inside its (lane, wave) cell.
  const placed = (tickets, B = board(db, L)) => {
    const parents = new Set(db.raw.prepare('SELECT DISTINCT parent FROM tickets WHERE parent IS NOT NULL').all().map(r => r.parent));
    const why = explainer(db, L);
    return tickets.map(t => {
      const out = { ...t, explain: why(t) };
      if (outcomeKey(t) !== t.id && !(parents.has(t.id) && !t.parent)) return out;
      const p = B.place.get(outcomeKey(t));
      return p ? { ...out, lane: p.lane, wave: p.wave, order: p.pos } : out;
    });
  };
  const count = (table, where = '1=1', ...a) => db.raw.prepare(`SELECT count(*) n FROM ${table} WHERE ${where}`).get(...a).n;

  // The route table. Add a route here and in docs/openapi.json.
  const routes = [
    { method: 'GET', path: '/api/tickets', handler: ({ url, res }) => {
      const { limit, offset } = page(url, 500);
      const ids = db.raw.prepare('SELECT id FROM tickets ORDER BY rank DESC, id LIMIT ? OFFSET ?').all(limit, offset).map(r => r.id);
      json(res, 200, placed(ids.map(db.ticket)), { 'x-total-count': count('tickets') });
    } },
    { method: 'GET', path: '/api/tickets/:id', handler: ({ params, res }) => {
      const t = db.ticket(params.id);
      if (!t) throw httpError(404, 'no ticket');
      json(res, 200, { ...t, entries: db.entries(params.id), runs: db.runs('ticket=?', params.id) });
    } },
    { method: 'GET', path: '/api/tickets/:id/why', handler: ({ params, res }) => {
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      const why = explain(db, params.id, L);
      json(res, 200, { ticket: params.id, why, explain: why });
    } },
    { method: 'POST', path: '/api/tickets/:id/notes', handler: async ({ params, req, res }) => {
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      const b = await body(req);
      if (typeof b.text !== 'string' || !b.text.trim()) throw httpError(400, 'text is required');
      const key = typeof b.key === 'string' && b.key ? b.key : `ui:note:${randomUUID()}`;
      const added = db.addEvent({ key, source: 'ui', type: 'note', ticket: params.id, payload: { text: b.text } });
      json(res, added ? 201 : 200, { key, added });
    } },
    // Redo: the owner sends a ticket back to work, with what to change. Any stage but a live run: a done ticket builds again.
    { method: 'POST', path: '/api/tickets/:id/redo', handler: async ({ params, req, res }) => {
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      if (db.runs(`ticket=? AND state IN ('running','cancelling')`, params.id).length) throw httpError(409, 'a run is going; cancel it first');
      const b = await body(req).catch(() => ({}));
      const text = typeof b?.text === 'string' ? b.text.trim() : '';
      if (text) db.addEvent({ key: `ui:redo:${randomUUID()}`, source: 'ui', type: 'note', ticket: params.id, payload: { text: `Redo: ${text}` } });
      db.setStage(params.id, 'ready');
      json(res, 200, { ticket: db.ticket(params.id) });
    } },
    { method: 'GET', path: '/api/runs', handler: ({ url, res }) => {
      const { limit, offset } = page(url, 200);
      json(res, 200, db.runs('1=1 ORDER BY started DESC, id LIMIT ? OFFSET ?', limit, offset), { 'x-total-count': count('runs') });
    } },
    { method: 'POST', path: '/api/runs/:id/cancel', handler: ({ params, res }) => {
      const r = cancelRun(db, params.id);
      json(res, r.ok ? 200 : r.error === 'no run' ? 404 : 409, r);
    } },
    { method: 'GET', path: '/api/lanes', handler: ({ res }) => json(res, 200, laneView()) },
    // Save the lanes and pools: the body is GET /api/lanes without used. A value in two lanes or mixed key kinds is a 400.
    { method: 'PUT', path: '/api/lanes', handler: async ({ req, res }) => {
      L = saveLanes(configFile, await body(req));
      json(res, 200, laneView());
    } },
    // Place an outcome in its lane: its wave (1 or more) and its order inside the wave. Body: { wave, order }.
    { method: 'PUT', path: '/api/outcomes/:id/place', handler: async ({ params, req, res }) => {
      const b = await body(req);
      if (b.wave === undefined && b.order === undefined) throw httpError(400, 'wave or order is required');
      if (b.wave !== undefined && (!Number.isInteger(b.wave) || b.wave < 1)) throw httpError(400, 'wave must be a whole number, 1 or more');
      if (b.order !== undefined && !Number.isInteger(b.order)) throw httpError(400, 'order must be a whole number');
      if (!db.placeOutcome(params.id, { wave: b.wave, order: b.order })) throw httpError(404, 'no outcome');
      db.addEvent({ key: `place:${params.id}:${db.now()}`, source: 'ui', type: 'place', ticket: db.ticket(params.id) ? params.id : null, payload: { wave: b.wave, order: b.order } }); // wakes the controller
      const t = db.ticket(params.id);
      const p = board(db, L).place.get(params.id);
      const o = db.outcome(params.id);
      json(res, 200, { ...(t ? placed([t])[0] : { id: params.id }), lane: p?.lane ?? null, wave: o.wave, order: p?.pos ?? 0 });
    } },
    { method: 'GET', path: '/api/next', handler: ({ res }) => json(res, 200, plan(db, L).map(x => ({ ticket: x.ticket.id, lane: x.lane }))) },
    { method: 'GET', path: '/api/stats', handler: ({ res }) => json(res, 200, stats()) },
    { method: 'GET', path: '/api/stream', handler: ({ res }) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      watcher.add(res);
    } },
    // A typed goal: a parent ticket that runs the outcome review. Body: { text, repo? }.
    { method: 'POST', path: '/api/goals', handler: async ({ req, res }) => {
      const b = await body(req);
      const t = addGoal(db, { text: b.text, repo: typeof b.repo === 'string' && b.repo ? b.repo : null }, { repos });
      db.addEvent({ key: `goal:${t.id}`, source: 'ui', type: 'goal', ticket: t.id, payload: {} }); // wakes the controller
      json(res, 201, t);
    } },
    // The planner behind the New outcome page: one model call per message. Body: { outcome, message, history }.
    { method: 'POST', path: '/api/planner', handler: async ({ req, res }) => {
      const b = await body(req);
      if (typeof b.message !== 'string' || !b.message.trim()) throw httpError(400, 'message is required');
      const r = await planOutcome(agent, { outcome: b.outcome && typeof b.outcome === 'object' ? b.outcome : {}, message: b.message, history: b.history }, { jobs });
      json(res, r.status, r.body);
    } },
    // The companion tools this machine can use, and a button that installs one (a fixed command per tool).
    { method: 'GET', path: '/api/integrations', handler: async ({ res }) => json(res, 200, await tools.list()) },
    // The same tools by the job each does, with the one in use. Choose another with POST /api/config { companions }.
    { method: 'GET', path: '/api/roles', handler: async ({ res }) => json(res, 200, tools.roles ? await tools.roles() : []) },
    // Pause, total slots and the chosen tools. The file is written and checked; the config watcher applies it.
    { method: 'GET', path: '/api/config', handler: ({ res }) => json(res, 200, S) },
    { method: 'POST', path: '/api/config', handler: async ({ req, res }) => {
      if (!configFile) throw httpError(405, 'this engine has no config file to save to');
      S = saveSettings(configFile, await body(req));
      json(res, 200, S);
    } },
    { method: 'POST', path: '/api/integrations/:id/install', handler: async ({ params, res }) => {
      json(res, 200, await tools.install(params.id));
    } },
    { method: 'POST', path: '/api/events', handler: async ({ req, res }) => json(res, 200, { added: db.addEvent(await body(req)) }) },
  ];
  const compiled = routes.map(r => ({ ...r, re: new RegExp(`^${r.path.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`) }));

  function stats() {
    const stages = Object.fromEntries(db.raw.prepare('SELECT stage, count(*) n FROM tickets GROUP BY stage ORDER BY stage').all().map(r => [r.stage, r.n]));
    const running = db.runs(`state='running'`);
    const used = usage(db, L);
    const done = db.raw.prepare(`SELECT ended - started ms FROM runs WHERE state='done' AND ended IS NOT NULL ORDER BY ended DESC, rowid DESC LIMIT 10`).all().map(r => r.ms);
    const group = ms => ({ ms, avg_ms: ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : null });
    return {
      stages,
      lanes: [...L.lanes, ...L.pools].map(l => ({ id: l.id, used: used[l.id] ?? 0, max: l.slots })),
      slots: { used: running.length, total: L.total },
      claim_to_done: { last5: group(done.slice(0, 5)), prev5: group(done.slice(5, 10)) },
      ...(trackerHealth(db) && { tracker: trackerHealth(db) }),
      machine,
      host: (h => ({ ...h, advice: recommendSlots(h) }))(host()),
      paused: S.paused,
    };
  }

  function allowOrigin(origin) {
    if (!origin) return null;
    return LOCAL.test(origin) || cors.includes(origin) || cors.includes('*') ? origin : null;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    try {
      if (p.startsWith('/hooks/') && req.method === 'POST') return await hooks(req, res, p.slice(7));
      if (p.startsWith('/api/')) {
        const origin = allowOrigin(req.headers.origin);
        if (origin) {
          res.setHeader('access-control-allow-origin', origin);
          res.setHeader('vary', 'origin');
          res.setHeader('access-control-expose-headers', 'x-total-count');
        }
        if (req.method === 'OPTIONS') {
          if (origin) {
            res.setHeader('access-control-allow-methods', 'GET, POST, PUT, OPTIONS');
            res.setHeader('access-control-allow-headers', 'authorization, content-type');
            res.setHeader('access-control-max-age', '600');
          }
          res.writeHead(204); return res.end();
        }
        const matches = compiled.map(r => ({ r, m: r.re.exec(p) })).filter(x => x.m);
        if (!matches.length) return json(res, 404, { error: 'no route' });
        const hit = matches.find(x => x.r.method === req.method);
        if (!hit) return json(res, 405, { error: 'method' }, { allow: matches.map(x => x.r.method).join(', ') });
        // A write from a page on another origin is refused, not only unanswered: CORS hides the reply, the request would still run.
        if (req.method !== 'GET' && req.headers.origin && !origin) return json(res, 403, { error: 'origin' });
        if (req.method !== 'GET' && token && req.headers.authorization !== `Bearer ${token}`) return json(res, 401, { error: 'token' });
        const params = Object.fromEntries(Object.entries(hit.m.groups ?? {}).map(([k, v]) => [k, decodeURIComponent(v)]));
        return await hit.r.handler({ req, res, url, params });
      }
      if (!web) return json(res, 404, { error: 'no web' });
      const file = normalize(join(web, p === '/' ? 'index.html' : p));
      if (!file.startsWith(web)) return json(res, 403, { error: 'path' });
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
      res.end(data);
    } catch (e) {
      if (res.headersSent) return res.end();
      json(res, e.status ?? (e.code === 'ENOENT' ? 404 : e.errors ? 400 : 500), { error: String(e.message ?? e) });
    }
  });
  // A config reload hands over new lanes and pools.
  server.configure = next => { L = layoutOf(next.lanes ?? [], next.slots, next.pools ?? []); S = settingsOf(next); };
  server.routes = routes.map(({ method, path }) => ({ method, path }));
  const close = server.close.bind(server);
  server.close = cb => { watcher.close(); return close(cb); };
  return server;
}
