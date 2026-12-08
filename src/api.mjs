// The API process: read the work database and take events. It also serves the app's pages from the web folder, so the
// app needs no server of its own.
// Routes live in one table (method, path, handler); docs/openapi.json describes the same table, and a test keeps them equal.
import { createServer } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, extname, normalize, relative, isAbsolute, sep } from 'node:path';
import { plan, explain, explainer, board, usage, workingRuns, outcomeKey } from './router.mjs';
import { layoutOf, saveLanes, setLaneMode, modeOf, MODES } from './lanes.mjs';
import { compareLane } from './compare.mjs';
import { cancelRun } from './runner.mjs';
import { createHooks, trackerHealth } from './intake.mjs';
import { plan as planOutcome, intake } from './planner.mjs';
import { addGoal } from '../adapters/tracker/local.mjs';
import { answer } from './questions.mjs';
import { integrations, httpError, roles, choose } from './integrations.mjs';
import { VERSION } from './update.mjs';
import { settings, saveSettings } from './config.mjs';

const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.json': 'application/json' };
// A local front end (a dev server or a desktop app's web view) may call the API from these origins by default.
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
// The API version: raise it when a route is added or changes, with info.version in docs/openapi.json. A page names
// the lowest API it needs, and the app reads this from the engine that answers.
// A lesson as the app reads it: 'repo:web' becomes scope 'repo' and repo 'web'; runs become sources. Its level is
// where it came from: runbook (imported from a file), you (the owner: the planner chat, or no source) or review (runs).
const levelOf = runs => runs.some(r => r.startsWith('file:')) ? 'runbook' : !runs.length || runs.includes('planner') ? 'you' : 'review';
const lessonView = ({ runs, scope, ...l }) => { const [kind, name] = scope.split(/:(.*)/); return { ...l, scope: kind, ...(name ? { [kind]: name } : {}), sources: runs, level: levelOf(runs) }; };

export const API_VERSION = '0.5.0';


// ?limit=&offset= on a list. The total goes in the x-total-count header; the body stays a plain array.
function page(url, max) {
  const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : max;
  const offset = Number(url.searchParams.get('offset') ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw httpError(400, 'limit must be 1 to 1000');
  if (!Number.isInteger(offset) || offset < 0) throw httpError(400, 'offset must be 0 or more');
  return { limit, offset };
}

// ?since=<change> (or ?after=, the same): only the rows changed after that change number (each row carries its own as
// change), oldest first. With a limit this is a stable cursor: a client keeps the last change it read and never skips a row.
// Returns [where, order, args]; with no cursor, the list's own order.
function since(url, order) {
  const key = ['after', 'since'].find(k => url.searchParams.has(k));
  if (!key) return ['1=1', order, []];
  const n = Number(url.searchParams.get(key));
  if (!Number.isInteger(n) || n < 0) throw httpError(400, `${key} must be a change number, 0 or more`);
  return ['change > ?', 'change', [n]];
}

// The stream: each committed change the bus publishes (a ticket, run, step or entry; from this process, or from
// another one through the wake file) reads the rows of that kind changed since the last read and pushes them.
// Nothing reads the database while nothing changes.
function createWatcher(db, { maxBuffered = 1 << 20, maxClients = 100 } = {}) {
  const q = sql => db.raw.prepare(sql);
  const sources = {
    ticket: { at: 'updated', key: r => `${r.id}`, sql: q('SELECT * FROM tickets WHERE updated >= ? ORDER BY updated'),
      top: q('SELECT max(updated) m FROM tickets'), shape: r => ({ ...r, blockers: JSON.parse(r.blockers) }) },
    run: { at: 'changed', key: r => `${r.id}:${r.state}`, sql: q('SELECT *, max(started, coalesce(ended, 0)) changed FROM runs WHERE max(started, coalesce(ended, 0)) >= ? ORDER BY changed'),
      top: q('SELECT max(max(started, coalesce(ended, 0))) m FROM runs'), shape: ({ changed, ...r }) => r },
    step: { at: 'at', key: r => `${r.run}/${r.id}:${r.state}:${r.attempts}`, sql: q('SELECT * FROM steps WHERE at >= ? ORDER BY at'),
      top: q('SELECT max(at) m FROM steps'), shape: r => ({ ...r, output: r.output ? JSON.parse(r.output) : null }) },
    entry: { at: 'at', key: r => r.key, sql: q('SELECT * FROM entries WHERE at >= ? ORDER BY at, rowid'),
      top: q('SELECT max(at) m FROM entries'), shape: r => ({ ...r, body: JSON.parse(r.body) }) },
  };
  const clients = new Set();
  // The event id is the database change number, so a client can say where it stopped (Last-Event-ID).
  const top = q("SELECT value FROM meta WHERE key='change'");
  const change = () => Number(top.get()?.value ?? 0);
  // A client whose buffer passes the bound is too slow: close it; it reconnects and resyncs.
  const send = (res, event, data) => {
    if (res.writableLength > maxBuffered) return res.destroy();
    res.write(`id: ${change()}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const dirty = new Set();
  function read() {
    for (const event of dirty) {
      const s = sources[event];
      const rows = s.sql.all(s.mark);
      const seen = new Set();
      for (const r of rows) {
        const sig = `${s.key(r)}@${r[s.at]}`;
        seen.add(sig);
        if (s.last.has(sig)) continue; // same millisecond as the mark, sent last time
        for (const c of clients) send(c, event, s.shape(r));
      }
      if (rows.length) { s.mark = rows.at(-1)[s.at]; s.last = new Set([...seen].filter(x => x.endsWith(`@${s.mark}`))); }
    }
    dirty.clear();
  }
  // Changes in one turn of the event loop are read once.
  let catchup = null;
  const onChange = kind => {
    if (!dirty.size) setImmediate(() => { try { read(); } catch { dirty.clear(); /* a busy database; the next change reads again */ } });
    for (const k of kind && sources[kind] ? [kind] : Object.keys(sources)) dirty.add(k);
  };
  return {
    full: () => clients.size >= maxClients,
    // lastId: the Last-Event-ID of a reconnect. Steps and entries have no change number, so a client that is not
    // exactly current gets one reset event and refetches its lists.
    add(res, lastId) {
      const now = change();
      if (lastId === undefined || !/^\d+$/.test(lastId) || Number(lastId) !== now) res.write(`id: ${now}\nevent: reset\ndata: {"change":${now}}\n\n`);
      if (!clients.size) {
        // start at the newest row so nothing old is replayed
        for (const s of Object.values(sources)) {
          s.mark = s.top.get().m ?? 0;
          s.last = new Set(s.sql.all(s.mark).map(r => `${s.key(r)}@${r[s.at]}`));
        }
        db.on('change', onChange);
        // fs.watch can drop a notification; the stream reads again from its stored marks now and then
        catchup = setInterval(() => onChange(), 10_000); catchup.unref();
      }
      clients.add(res);
      const beat = setInterval(() => res.write(': beat\n\n'), 15_000);
      res.on('close', () => {
        clearInterval(beat);
        clients.delete(res);
        if (!clients.size) { db.off('change', onChange); clearInterval(catchup); }
      });
    },
    close() { for (const c of clients) c.end(); },
  };
}

export function createApi(db, { lanes = [], slots = 1, pools = [], configFile = null, web = null, token = process.env.OF_TOKEN, cors = [], hooks: hookOpts, repos = null, agent = null, log = console.error, jobs = [], tools = integrations(), cutover = {}, stream = {}, limits = {} } = {}) {
  const hooks = createHooks(db, hookOpts); // signed webhooks; they carry their own signature, not the token
  const json = (res, code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
  // The one error answer: { error: message, code, details? }. A 5xx is logged by the catch, and its text is never sent.
  const fail = (res, e, headers = {}) => json(res, e.status, { error: e.message, code: e.code, ...(e.details === undefined ? {} : { details: e.details }) }, headers);
  const body = req => new Promise((ok, no) => { let b = ''; req.on('data', d => (b += d)); req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch { no(httpError(400, 'body is not JSON')); } }); });
  const watcher = createWatcher(db, stream);
  let root = null; // the real page folder, chosen on each page load: a new version installed meanwhile never mixes into one load
  // The lanes and pools this API reads; PUT /api/lanes and a config reload replace them.
  let L = layoutOf(lanes, slots, pools);
  const laneView = () => {
    const used = usage(db, L);
    return { key: L.key, lanes: L.lanes.map(l => ({ id: l.id, values: l.catchAll ? [] : [...(l.values ?? [])], slots: l.slots, used: used[l.id] ?? 0, mode: modeOf(l), ...(l.catchAll ? { catchAll: true } : {}) })),
      pools: L.pools.map(p => ({ id: p.id, jobs: [...p.jobs], slots: p.slots, used: used[p.id] ?? 0, mode: modeOf(p) })) };
  };
  // Every ticket carries explain, its waiting reason. An outcome ticket (a goal: its own outcome, or a parent with
  // no parent) also carries its lane and order: its position from 0 inside its lane.
  const placed = (tickets, B = board(db, L)) => {
    const parents = new Set(db.raw.prepare('SELECT DISTINCT parent FROM tickets WHERE parent IS NOT NULL').all().map(r => r.parent));
    const why = explainer(db, L);
    return tickets.map(t => {
      const out = { ...t, explain: why(t), lines: db.lines(t.id) };
      if (outcomeKey(t) !== t.id && !(parents.has(t.id) && !t.parent)) return out;
      const p = B.place.get(outcomeKey(t));
      return p ? { ...out, lane: p.lane, order: p.pos } : out;
    });
  };
  const count = (table, where = '1=1', ...a) => db.raw.prepare(`SELECT count(*) n FROM ${table} WHERE ${where}`).get(...a).n;

  // The route table. Add a route here and in docs/openapi.json.
  const routes = [
    { method: 'GET', path: '/api/version', handler: ({ res }) => json(res, 200, { version: VERSION, api: API_VERSION }) },
    { method: 'GET', path: '/api/tickets', handler: ({ url, res }) => {
      const { limit, offset } = page(url, 100);
      const [where, order, args] = since(url, 'rank DESC, id');
      const ids = db.raw.prepare(`SELECT id FROM tickets WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, limit, offset).map(r => r.id);
      json(res, 200, placed(ids.map(db.ticket)), { 'x-total-count': count('tickets', where, ...args) });
    } },
    { method: 'GET', path: '/api/tickets/:id', handler: ({ params, res }) => {
      const t = db.ticket(params.id);
      if (!t) throw httpError(404, 'no ticket');
      json(res, 200, { ...t, lines: db.lines(params.id), entries: db.entries(params.id), runs: db.runs('ticket=?', params.id) });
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
    // Restart a stopped ticket: it becomes ready, so a new run can start. 409 when it is not stopped.
    { method: 'POST', path: '/api/tickets/:id/restart', handler: ({ params, res }) => {
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      if (!db.reopen(params.id, 'ui')) throw httpError(409, 'the ticket is not stopped');
      json(res, 200, db.ticket(params.id));
    } },
    { method: 'POST', path: '/api/tickets/:id/answer', handler: async ({ params, req, res }) => {
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      const { round, choice = null, text = '' } = await body(req);
      const q = db.entries(params.id, 'question').find(e => e.round === round);
      if (!q) throw httpError(409, 'no question in that round');
      if (choice !== null && !q.body.choices?.some(c => (c.label ?? c) === choice)) throw httpError(400, 'choice is not one the question offers');
      if (typeof text !== 'string' || (choice === null && !text.trim())) throw httpError(400, 'a choice or text is required');
      const added = answer(db, params.id, { round, choice, text });
      json(res, added ? 201 : 200, { round, added });
    } },
    { method: 'GET', path: '/api/blobs/:hash', handler: ({ params, res }) => {
      const b = db.blob(params.hash);
      if (!b) throw httpError(404, 'no blob');
      // Content-addressed: the bytes behind a hash never change.
      res.writeHead(200, { 'content-type': b.type, 'cache-control': 'public, max-age=31536000, immutable' });
      res.end(b.data);
    } },
    { method: 'GET', path: '/api/runs', handler: ({ url, res }) => {
      const { limit, offset } = page(url, 200);
      const [where, order, args] = since(url, 'started DESC, id');
      json(res, 200, db.runs(`${where} ORDER BY ${order} LIMIT ? OFFSET ?`, ...args, limit, offset), { 'x-total-count': count('runs', where, ...args) });
    } },
    { method: 'GET', path: '/api/runs/:id', handler: ({ params, res }) => {
      const r = db.runRecord(params.id);
      if (!r) throw httpError(404, 'no run');
      json(res, 200, r);
    } },
    { method: 'POST', path: '/api/runs/:id/cancel', handler: ({ params, res }) => {
      json(res, 200, cancelRun(db, params.id));
    } },
    { method: 'GET', path: '/api/lanes', handler: ({ res }) => json(res, 200, laneView()) },
    // Save the lanes and pools: the body is GET /api/lanes without used. A value in two lanes or mixed key kinds is a 400.
    { method: 'PUT', path: '/api/lanes', handler: async ({ req, res }) => {
      if (!configFile) throw httpError(409, 'no config file');
      L = saveLanes(configFile, await body(req));
      json(res, 200, laneView());
    } },
    // Set one lane's or pool's mode (live, plan-only, off) in the config file. Body: { mode, force? }.
    // With an incumbent's results file configured, going live needs the lane's cutover gate met (or force: true).
    { method: 'POST', path: '/api/lanes/:id', handler: async ({ params, req, res }) => {
      const { mode, force } = await body(req);
      if (!MODES.includes(mode)) throw httpError(400, `mode must be one of ${MODES.join(', ')}`);
      const lane = [...L.lanes, ...L.pools].find(l => l.id === params.id);
      if (!lane) throw httpError(404, 'no lane or pool');
      if (!configFile) throw httpError(409, 'no config file');
      if (mode === 'live' && modeOf(lane) !== 'live' && cutover.incumbent && force !== true) {
        const gate = compareLane(db, lane.id, cutover);
        if (!gate.ok) throw httpError(409, `lane ${lane.id} has not met its cutover gate: ${gate.why.join('; ')}`, { code: 'cutover_gate', details: gate });
      }
      lane.mode = setLaneMode(configFile, params.id, mode).mode; // the config reload brings the same; the answer shows it now
      json(res, 200, laneView());
    } },
    // Place an outcome in its lane: its order there. Body: { order }. Waves are gone: a body with wave is refused.
    { method: 'PUT', path: '/api/outcomes/:id/place', handler: async ({ params, req, res }) => {
      const b = await body(req);
      if (b.wave !== undefined) throw httpError(400, 'waves are removed; send { order } only');
      if (b.order === undefined) throw httpError(400, 'order is required');
      if (b.order !== undefined && !Number.isInteger(b.order)) throw httpError(400, 'order must be a whole number');
      if (b.order < 0 || b.order > 9999) throw httpError(400, 'order must be 0 to 9999');
      if (!db.placeOutcome(params.id, { order: b.order })) throw httpError(404, 'no outcome');
      db.addEvent({ key: `place:${params.id}:${db.now()}`, source: 'ui', type: 'place', ticket: db.ticket(params.id) ? params.id : null, payload: { order: b.order } }); // wakes the controller
      const t = db.ticket(params.id);
      const p = board(db, L).place.get(params.id);
      json(res, 200, { ...(t ? placed([t])[0] : { id: params.id }), lane: p?.lane ?? null, order: p?.pos ?? 0 });
    } },
    { method: 'GET', path: '/api/next', handler: ({ res }) => json(res, 200, plan(db, L).map(x => ({ ticket: x.ticket.id, lane: x.lane }))) },
    { method: 'GET', path: '/api/stats', handler: ({ res }) => json(res, 200, stats()) },
    { method: 'GET', path: '/api/stream', handler: ({ req, res }) => {
      if (watcher.full()) throw httpError(503, 'too many stream clients');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      watcher.add(res, req.headers['last-event-id']);
    } },
    // A typed goal: a parent ticket that runs the outcome review. Body: { text, repo?, key? }; key or the Idempotency-Key header makes a retry return the same goal.
    { method: 'POST', path: '/api/goals', handler: async ({ req, res }) => {
      const b = await body(req);
      // A client key (body.key or the Idempotency-Key header) makes a retry safe: a repeat returns the goal it made, status 200.
      const hk = req.headers['idempotency-key'];
      const ck = typeof b.key === 'string' && b.key ? b.key : typeof hk === 'string' && hk ? hk : null;
      const evKey = ck ? `goal:key:${ck}` : null;
      const seen = evKey ? db.raw.prepare('SELECT ticket FROM events WHERE key=?').get(evKey) : null;
      if (seen?.ticket && db.ticket(seen.ticket)) return json(res, 200, db.ticket(seen.ticket));
      const t = addGoal(db, { text: b.text, repo: typeof b.repo === 'string' && b.repo ? b.repo : null }, { repos, source: 'ui', key: evKey });
      json(res, 201, t);
    } },
    // The planner behind the New outcome page: one model call per message. Body: { outcome, message, history }.
    { method: 'POST', path: '/api/planner', handler: async ({ req, res, signal }) => {
      const b = await body(req);
      if (typeof b.message !== 'string' || !b.message.trim()) throw httpError(400, 'message is required');
      const r = await planOutcome(agent, { outcome: b.outcome && typeof b.outcome === 'object' ? b.outcome : {}, message: b.message, history: b.history }, { jobs, signal });
      signal.throwIfAborted();
      for (const text of r.body.lessons ?? []) db.keepLesson({ text, source: 'planner' }); // proposed, for the owner to keep or retire
      json(res, r.status, r.body);
    } },
    // The intake chat of the New outcome page, as an AI SDK UI message stream (protocol v1). Body: { outcome, messages }
    // (UI messages). The planner asks one question at a time (an askQuestion tool part) until the outcome is clear,
    // then sends a proposeOutcome tool part with the title, done-when lines and plan.
    { method: 'POST', path: '/api/planner/stream', handler: async ({ req, res, signal }) => {
      const b = await body(req);
      const msgs = Array.isArray(b.messages) ? b.messages : [];
      if (!msgs.some(m => m?.role === 'user')) throw httpError(400, 'a user message is required');
      if (!agent?.complete) return fail(res, httpError(501, 'no agent configured'));
      // The answer comes first, then the 200: a slow or failed model call is still a plain 504 or error part, never a cut-off stream.
      const out = await intake(agent, { outcome: b.outcome && typeof b.outcome === 'object' ? b.outcome : {}, messages: msgs }, { jobs, signal });
      signal.throwIfAborted(); // the deadline or the client's leaving decides the reply, not the error part the agent's abort became
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-vercel-ai-ui-message-stream': 'v1' });
      for (const c of out) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.end('data: [DONE]\n\n');
    } },
    // Lessons, newest first, in the app's shape: scope is all, repo or board, with the repo or board name beside it;
    // sources are the runs (or files) it came from. ?scope= takes a kind (repo) or a kind and name (repo:web); ?status= filters.
    { method: 'GET', path: '/api/lessons', handler: ({ url, res }) => {
      const scope = url.searchParams.get('scope');
      const status = url.searchParams.get('status');
      if (status !== null && !['proposed', 'kept', 'retired'].includes(status)) throw httpError(400, 'status must be proposed, kept or retired');
      const { limit, offset } = page(url, 1000);
      const all = db.lessons({ status })
        .filter(l => !scope || l.scope === scope || l.scope.split(':')[0] === scope);
      json(res, 200, all.slice(offset, offset + limit).map(lessonView), { 'x-total-count': all.length });
    } },
    // Keep or retire a lesson ({ status }), or change its text ({ text }, trimmed; an empty text is ignored).
    { method: 'POST', path: '/api/lessons/:id', handler: async ({ params, req, res }) => {
      const { status, text } = await body(req);
      let l;
      try { l = db.setLesson(params.id, status, typeof text === 'string' ? text.trim() || null : null); } catch { throw httpError(400, 'status must be proposed, kept or retired'); }
      if (!l) throw httpError(404, 'no lesson');
      json(res, 200, lessonView(l));
    } },
    // The companion tools this machine can use, and a button that installs one (a fixed command per tool).
    { method: 'GET', path: '/api/integrations', handler: async ({ res, signal }) => json(res, 200, await tools.list({ signal })) },
    { method: 'POST', path: '/api/integrations/:id/install', handler: async ({ params, res, signal }) => {
      json(res, 200, await tools.install(params.id, { signal }));
    } },
    // The engine's settings from its config file: { paused, companions }.
    { method: 'GET', path: '/api/config', handler: ({ res }) => {
      if (!configFile) throw httpError(409, 'no config file');
      json(res, 200, settings(configFile));
    } },
    // Change some of them ({ paused?, companions? }); the engine reloads the file without a restart.
    { method: 'POST', path: '/api/config', handler: async ({ req, res }) => {
      if (!configFile) throw httpError(409, 'no config file');
      json(res, 200, saveSettings(configFile, await body(req)));
    } },
    // The companion roles: each one's question, the tools that fill it and the one chosen; a POST records a choice.
    { method: 'GET', path: '/api/roles', handler: async ({ res, signal }) => {
      if (!configFile) throw httpError(409, 'no config file');
      json(res, 200, await roles(tools, configFile, { signal }));
    } },
    { method: 'POST', path: '/api/roles/:role', handler: async ({ params, req, res, signal }) => {
      if (!configFile) throw httpError(409, 'no config file');
      json(res, 200, await choose(tools, configFile, params.role, (await body(req)).tool ?? null, { signal }));
    } },
    // The measured values of a ticket's done-when lines (only lines with a value), in line order.
    { method: 'GET', path: '/api/metrics', handler: ({ url, res }) => {
      const ticket = url.searchParams.get('ticket');
      if (!ticket) throw httpError(400, 'ticket is required');
      const lines = db.lines(ticket);
      if (!db.ticket(ticket) && !lines.length) throw httpError(404, 'no ticket');
      json(res, 200, lines.filter(l => l.value != null).map(({ line, text, value, at }) => ({ line, text, value, at })));
    } },
    { method: 'POST', path: '/api/events', handler: async ({ req, res }) => json(res, 200, { added: db.addEvent(await body(req)) }) },
  ];
  // The routes that call a model or start a process: each has a deadline (504 when it passes), an abort signal that
  // fires when the client leaves or the deadline passes, and a share of a small in-flight limit (429 above it).
  const MODEL = limits.model ?? 200_000, PROC = limits.process ?? 30_000;
  const guards = new Map([['POST /api/planner', MODEL], ['POST /api/planner/stream', MODEL], ['GET /api/integrations', PROC],
    ['POST /api/integrations/:id/install', limits.install ?? 6 * 60_000], ['GET /api/roles', PROC], ['POST /api/roles/:role', PROC]]);
  const maxBusy = limits.busy ?? 4;
  let busy = 0;
  const guarded = async (ms, handler, ctx) => {
    if (busy >= maxBusy) return json(ctx.res, 429, { error: 'busy' }, { 'retry-after': '5' });
    busy++;
    const ac = new AbortController();
    const left = () => { if (!ctx.res.writableEnded) ac.abort(httpError(499, 'client left')); };
    ctx.res.on('close', left);
    const timer = setTimeout(() => ac.abort(httpError(504, 'timed out')), ms);
    const stop = new Promise((_, no) => ac.signal.addEventListener('abort', () => no(ac.signal.reason), { once: true }));
    stop.catch(() => {});
    const work = handler({ ...ctx, signal: ac.signal });
    work.catch(() => {}); // when the deadline wins, a late failure of the work is not reported again
    try { return await Promise.race([work, stop]); }
    finally { clearTimeout(timer); ctx.res.off('close', left); busy--; if (!ac.signal.aborted) ac.abort(); }
  };
  const compiled = routes.map(r => ({ ...r, re: new RegExp(`^${r.path.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`) }));

  function stats() {
    const stages = Object.fromEntries(db.raw.prepare('SELECT stage, count(*) n FROM tickets GROUP BY stage ORDER BY stage').all().map(r => [r.stage, r.n]));
    const running = workingRuns(db);
    const used = usage(db, L, undefined, running);
    const done = db.raw.prepare(`SELECT ended - started ms FROM runs WHERE state='done' AND ended IS NOT NULL ORDER BY ended DESC, rowid DESC LIMIT 10`).all().map(r => r.ms);
    const group = ms => ({ ms, avg_ms: ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : null });
    return {
      stages,
      lanes: [...L.lanes, ...L.pools].map(l => ({ id: l.id, used: used[l.id] ?? 0, max: l.slots })),
      slots: { used: running.length, total: L.total },
      claim_to_done: { last5: group(done.slice(0, 5)), prev5: group(done.slice(5, 10)) },
      // Each stopped ticket with its stop: the kind, the owner's class and the error of its last finding.
      stopped: db.raw.prepare(`SELECT id FROM tickets WHERE stage='stopped' ORDER BY updated DESC, id`).all().map(({ id }) => {
        const { kind = null, class: cls = null, error = null } = db.entries(id, 'finding').at(-1)?.body ?? {};
        return { id, kind, class: cls, error };
      }),
      ...(trackerHealth(db) && { tracker: trackerHealth(db) }),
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
        if (!matches.length) return fail(res, httpError(404, 'no route'));
        const hit = matches.find(x => x.r.method === req.method);
        if (!hit) return fail(res, httpError(405, 'method not allowed'), { allow: matches.map(x => x.r.method).join(', ') });
        // A write from a page on another origin is refused, not only unanswered: CORS hides the reply, the request would still run.
        if (req.method !== 'GET' && req.headers.origin && !origin) return fail(res, httpError(403, 'origin not allowed'));
        if (req.method !== 'GET' && token && req.headers.authorization !== `Bearer ${token}`) return fail(res, httpError(401, 'token missing or wrong'));
        const params = Object.fromEntries(Object.entries(hit.m.groups ?? {}).map(([k, v]) => [k, decodeURIComponent(v)]));
        const ms = guards.get(`${hit.r.method} ${hit.r.path}`);
        return await (ms ? guarded(ms, hit.r.handler, { req, res, url, params }) : hit.r.handler({ req, res, url, params }));
      }
      if (!web) return fail(res, httpError(404, 'no web'));
      if (p === '/' || !root) root = await realpath(web);
      const inside = f => { const rel = relative(root, f); return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); };
      const want = normalize(join(root, p === '/' ? 'index.html' : p));
      if (!inside(want)) return fail(res, httpError(403, 'path outside the web folder'));
      // The real path, so a symlink inside the web folder cannot reach outside it; a folder is not a file.
      const file = await realpath(want).catch(e => { throw e.code === 'ENOENT' ? httpError(404, 'no such file') : e; });
      if (!inside(file)) return fail(res, httpError(403, 'path outside the web folder'));
      if (!(await stat(file)).isFile()) return fail(res, httpError(404, 'no such file'));
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(data);
    } catch (e) {
      // A thrown error with a 4xx status (a config check, an upload limit) is a client error; anything else is a 500 whose text stays in the log.
      const api = e.apiError ? e : e.status >= 400 && e.status < 500 ? httpError(e.status, e.message) : null;
      if (!api) log('api error', req.method, p, e);
      if (res.headersSent) return res.end();
      fail(res, api ?? httpError(500, 'internal error'));
    }
  });
  // A config reload hands over new lanes and pools.
  server.configure = next => { L = layoutOf(next.lanes ?? [], next.slots, next.pools ?? []); };
  server.routes = [...routes.map(({ method, path }) => ({ method, path })), ...hooks.names.map(n => ({ method: 'POST', path: `/hooks/${n}` }))];
  const close = server.close.bind(server);
  server.close = cb => { watcher.close(); return close(cb); };
  return server;
}
