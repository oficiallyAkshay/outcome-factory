// The API process: read the work database and take events. It also serves the app's pages from the web folder, so the
// app needs no server of its own.
// Routes live in one table (method, path, handler); docs/openapi.json describes the same table, and a test keeps them equal.
import { createServer } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { join, extname, normalize, relative, isAbsolute, sep } from 'node:path';
import { schedule, explain, explainer, board, usage, workingRuns, outcomeKey } from './router.mjs';
import { layoutOf, saveLanes, setLaneMode, modeOf, MODES } from './lanes.mjs';
import { decideLaneMode } from './compare.mjs';
import { cancelRun } from './runner.mjs';
import { createHooks, trackerHealth, readRaw } from './intake.mjs';
import { plan as planOutcome, intake } from './planner.mjs';
import { addGoal } from '../adapters/tracker/local.mjs';
import { answer } from './questions.mjs';
import { reviewRounds } from './outcomes.mjs';
import { integrations, httpError, roles, choose } from './integrations.mjs';
import { VERSION } from './update.mjs';
import { settings, saveSettings } from './config.mjs';
import { assertValid } from './schema.mjs';

const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.json': 'application/json' };
// The API answers only a request whose Host names this machine (a DNS-rebound name is refused), and only a page
// served by the engine itself, or listed in "cors", may call it from a browser.
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
// The API version: raise it when a route is added or changes, with info.version in docs/openapi.json. A page names
// the lowest API it needs, and the app reads this from the engine that answers.
// A lesson as the app reads it: 'repo:web' becomes scope 'repo' and repo 'web'; runs become sources. Its level is
// where it came from: runbook (imported from a file), you (the owner: the planner chat, or no source) or review (runs).
const levelOf = runs => runs.some(r => r.startsWith('file:')) ? 'runbook' : !runs.length || runs.includes('planner') ? 'you' : 'review';
const lessonView = ({ runs, scope, ...l }) => { const [kind, name] = scope.split(/:(.*)/); return { ...l, scope: kind, ...(name ? { [kind]: name } : {}), sources: runs, level: levelOf(runs) }; };

const UI_TICKET_FIELDS = ['id', 'title', 'body', 'repo', 'job', 'parent', 'blockers', 'rank', 'kind', 'intent', 'line'];
const UI_EVENT_TYPES = ['ticket.upsert', 'note'];
export const API_VERSION = '0.7.1';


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

// A step's label: the plain present-tense line its runbook gives it ("Writing the change"), or null. It is read from the
// runbook the run started with (runbook_hash), so a runbook edit never relabels a run; a nested step (a workflow step's
// runbook, "<sid>>review/apply") is found in that runbook's children. Each run's labels are read once and kept.
function labeler(db) {
  const cache = new Map();
  const labelsOf = run => {
    if (cache.has(run)) return cache.get(run);
    const m = new Map();
    let rb = null;
    try { rb = db.runbookOf(run); } catch {}
    for (const book of rb ? [rb, ...Object.values(rb.children ?? {})] : [])
      for (const s of book.steps ?? []) if (typeof s.label === 'string' && !m.has(`${book.id}/${s.id}`)) m.set(`${book.id}/${s.id}`, s.label);
    if (cache.size > 2000) cache.clear();
    cache.set(run, m);
    return m;
  };
  return (run, id) => labelsOf(run).get(String(id).split('>').at(-1)) ?? null;
}

// Each ticket's current step: { run, step, label, state, at } for the newest running or waiting step of its open run
// (running or waiting), in one query for every ticket; a ticket with none has no entry.
function nowOf(db, label) {
  const out = new Map();
  for (const r of db.raw.prepare(`SELECT r.ticket, r.id run, s.id step, s.state, s.at FROM runs r JOIN steps s ON s.run=r.id
    WHERE r.state IN ('running','waiting') AND s.state IN ('running','waiting') ORDER BY s.at, s.rowid`).all())
    out.set(r.ticket, { run: r.run, step: r.step, label: label(r.run, r.step), state: r.state, at: r.at });
  return out;
}

// The stream: each committed change the bus publishes (a ticket, run, step, entry, outcome or Done-when line; from this
// process, or from another one through the wake file) reads the rows changed after the last change number read and
// pushes them, oldest change first. Every message's id: is its row's change number, from the one counter all those
// rows share, so a client that reconnects with Last-Event-ID (or ?since=) gets what it missed. Nothing reads the
// database while nothing changes. A ticket, run, outcome or line message also sends a `board` signal: the explain, lane and
// order of other tickets depend on it, so a client reloads the lists (their rows carry those) on it.
// maxBuffered: a client whose buffer passes it is too slow and is closed (it reconnects with its last change number);
// maxReplay: a reconnect more than that many changed rows behind gets a `reset` instead of a replay, so one client can
// never make the engine read and shape the whole database; maxClients: a new stream past it is refused with a 503.
function createWatcher(db, { view = rows => rows, label = () => null, maxBuffered = 1 << 20, maxClients = 100, maxReplay = 5000, log = () => {} } = {}) {
  const q = sql => db.raw.prepare(sql);
  // batch (optional) maps all the shaped rows of one read at once, so a view that builds shared state builds it once per batch.
  const src = (table, shape, batch = null) => ({ shape, batch, sql: q(`SELECT * FROM ${table} WHERE change > ? ORDER BY change`),
    top: q(`SELECT max(change) m FROM ${table}`), count: q(`SELECT count(*) n FROM ${table} WHERE change > ?`) });
  const sources = {
    ticket: src('tickets', r => ({ ...r, blockers: JSON.parse(r.blockers) }), view),
    run: src('runs', r => r),
    step: src('steps', r => ({ ...r, output: r.output ? JSON.parse(r.output) : null, label: label(r.run, r.id) })),
    entry: src('entries', r => ({ ...r, body: JSON.parse(r.body) })),
    // The stored sort key is sent as sort_key: `order` elsewhere is the position from 0 inside the lane.
    outcome: src('outcomes', ({ ord, ...r }) => ({ ...r, sort_key: ord })),
    line: src('lines', r => r),
    // An alarm row also carries its count: 0 means the fault is gone.
    alarm: src('alarms', r => r),
    // A lesson row goes through lessonView, the same view the lessons list uses, without its history (the page reloads the list on the message).
    lesson: src('lessons', ({ change, ...l }) => lessonView({ ...l, runs: JSON.parse(l.runs) })),
  };
  // An entry moves the board only when it feeds a hold or an explain: a question, an answer or a billing alarm entry.
  const BOARD = new Set(['ticket', 'run', 'outcome', 'line', 'alarm']);
  const moves = (k, d) => BOARD.has(k) || (k === 'entry' && (d.kind === 'question' || d.kind === 'answer' || String(d.key).startsWith('alarm:billing:')));
  const clients = new Set();
  const frame = (id, event, data) => `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  // The messages for every row of the given kinds changed after the marks, oldest change first, then one board signal.
  function replay(kinds, from, to = {}) {
    const out = [];
    for (const k of kinds) {
      const rows = sources[k].sql.all(from[k] ?? 0).filter(r => r.change <= (to[k] ?? Infinity));
      const shaped = sources[k].shape ? rows.map(sources[k].shape) : rows;
      const views = sources[k].batch ? sources[k].batch(shaped) : shaped;
      rows.forEach((r, i) => out.push([r.change, k, views[i]]));
    }
    out.sort((x, y) => x[0] - y[0]);
    const text = out.map(([c, k, d]) => frame(c, k, d));
    if (out.some(([, k, d]) => moves(k, d))) text.push(frame(out.at(-1)[0], 'board', { change: out.at(-1)[0] }));
    return text;
  }
  let mark = {};
  const top = () => Object.fromEntries(Object.entries(sources).map(([k, s]) => [k, s.top.get().m ?? 0]));
  const dirty = new Set();
  // A client whose buffer passes the bound is too slow: close it; it reconnects with its last change number and gets what it missed.
  // Every write to a client (live frame, reconnect replay, heartbeat) goes through here. It returns false once the client is closed.
  const send = (c, text) => {
    if (c.destroyed || c.writableLength > maxBuffered) { c.destroy(); return false; }
    c.write(text);
    return true;
  };
  function read() {
    const kinds = [...dirty];
    const from = mark, now = top();
    // Only the kinds replayed move their marks, and only once the replay worked: a kind whose notification has not
    // arrived yet keeps its old mark, and a read that throws leaves its kinds dirty to be tried again.
    const texts = replay(kinds, from, now);
    for (const text of texts) for (const c of clients) send(c, text);
    mark = { ...mark, ...Object.fromEntries(kinds.map(k => [k, now[k]])) };
    for (const k of kinds) dirty.delete(k);
  }
  // Changes in one turn of the event loop are read once.
  let catchup = null, scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => { scheduled = false; try { read(); } catch (e) { log(`stream read failed: ${e?.message ?? e}`); /* a busy database; the kinds stay dirty and the next change or catchup reads again */ } });
  };
  const onChange = kind => {
    for (const k of kind && sources[kind] ? [kind] : Object.keys(sources)) dirty.add(k);
    schedule();
  };
  return {
    // `from` is a change number (Last-Event-ID or ?since=): replay every change after it before going live; null starts at the newest.
    full: () => clients.size >= maxClients,
    // State that is no row (pause, lane layout or mode, a config reload) changed: send `config` with a new number from the one
    // counter, then `board`, so a client reloads the views that depend on it. Rows already waiting go first, so the ids stay in order.
    config() {
      if (!clients.size) return;
      try {
        if (dirty.size) read();
        const change = db.bumpChange();
        const text = frame(change, 'config', { change }) + frame(change, 'board', { change });
        for (const c of clients) send(c, text);
      } catch { /* a busy database: the client's next poll or the next change covers it */ }
    },
    add(res, from = null) {
      if (!clients.size) {
        mark = top(); db.on('change', onChange);
        // fs.watch can drop a notification; the stream reads again from its stored marks now and then
        catchup = setInterval(() => onChange(), 10_000); catchup.unref();
      }
      const latest = Math.max(...Object.values(mark), Number(db.meta('change') ?? 0)); // a config frame's number is no row mark, but a client may hold it
      if (from !== null && from > latest) send(res, frame(latest, 'reset', { change: latest })); // a counter from another database: reload everything
      else if (from !== null && Object.values(sources).reduce((n, s) => n + s.count.get(from).n, 0) > maxReplay) send(res, frame(latest, 'reset', { change: latest })); // too far behind to replay: reload everything
      else if (from !== null) for (const text of replay(Object.keys(sources), Object.fromEntries(Object.keys(sources).map(k => [k, from])), mark)) if (!send(res, text)) break; // a client past the bound is closed and gets no more of the replay
      clients.add(res);
      const beat = setInterval(() => send(res, ': beat\n\n'), 15_000);
      res.on('close', () => {
        clearInterval(beat);
        clients.delete(res);
        if (!clients.size) { db.off('change', onChange); clearInterval(catchup); }
      });
    },
    close() { for (const c of clients) c.end(); },
  };
}

function parseUrl(target) {
  try { return new URL(target, 'http://x'); } catch { throw Object.assign(new Error('bad request target'), { status: 400 }); }
}

export function createApi(db, { lanes = [], slots = 1, pools = [], configFile = null, web = null, token = process.env.OF_TOKEN, cors = [], hooks: hookOpts, repos = null, agent = null, log = console.error, jobs = [], outcomeJob = undefined, tools = integrations(), cutover = {}, stream = {}, limits = {}, paused: startPaused, onSettings = () => {}, updates = null } = {}) {
  const hooks = createHooks(db, hookOpts); // signed webhooks; they carry their own signature, not the token
  const json = (res, code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
  // The one error answer: { error: message, code, details? }. A 5xx is logged by the catch, and its text is never sent.
  const fail = (res, e, headers = {}) => json(res, e.status, { error: e.message, code: e.code, ...(e.details === undefined ? {} : { details: e.details }) }, e.close ? { connection: 'close', ...headers } : headers);
  // The body is a plain JSON object, at most 1 MiB; anything else is a 400 (413 when too large).
  const decodeParam = v => { try { return decodeURIComponent(v); } catch { throw httpError(400, 'bad path encoding'); } };
  const body = async req => {
    const raw = await readRaw(req);
    if (!raw) return {};
    let v;
    try { v = JSON.parse(raw); } catch { throw httpError(400, 'body is not JSON'); }
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw httpError(400, 'body must be a JSON object');
    return v;
  };
  const labelOf = labeler(db); // a step's runbook label
  const record = id => { const r = db.runRecord(id); return r && { ...r, steps: r.steps.map(x => ({ ...x, label: labelOf(x.run, x.id) })) }; };
  const watcher = createWatcher(db, { ...stream, log, label: labelOf, view: rows => placed(rows.map(t => db.ticket(t.id) ?? t)) }); // the stream sends the same ticket view as the list
  let root = null; // the real page folder, chosen on each page load: a new version installed meanwhile never mixes into one load
  // The lanes and pools this API reads; PUT /api/lanes and a config reload replace them.
  let L = layoutOf(lanes, slots, pools);
  // Why starts wait, or false: the config pause, else the capacity pause (every account exhausted) the controller keeps in meta.
  const capacityUntil = () => { const t = Number(db.meta('capacity_until') ?? 0); return t > db.now() ? t : null; };
  // One pause for the API and the controller: with `paused` given (the engine), the API holds the value the controller holds (a reload or a POST /api/config
  // sets both), never a re-read of a file the watcher may have refused; without it (no controller) it reads the file, and a half-written file is not a pause.
  let pausedNow = startPaused;
  const filePaused = () => { try { return settings(configFile).paused; } catch { return false; } };
  const guardReason = () => db.meta('guard_reason') || false; // busy (CPU or memory) or low disk: the controller starts nothing, so the answer says so
  const isPaused = () => (pausedNow ?? (configFile && filePaused())) || (capacityUntil() ? `starts wait until ${new Date(capacityUntil()).toISOString()}, capacity` : guardReason());
  const laneView = () => {
    const used = usage(db, L);
    return { key: L.key, lanes: L.lanes.map(l => ({ id: l.id, values: l.catchAll ? [] : [...(l.values ?? [])], slots: l.slots, used: used[l.id] ?? 0, mode: modeOf(l), ...(l.catchAll ? { catchAll: true } : {}) })),
      pools: L.pools.map(p => ({ id: p.id, jobs: [...p.jobs], slots: p.slots, used: used[p.id] ?? 0, mode: modeOf(p) })) };
  };
  // Whether a ticket is an outcome's head: its own outcome, or a parent with no parent.
  const headTest = () => {
    const parents = new Set(db.raw.prepare('SELECT DISTINCT parent FROM tickets WHERE parent IS NOT NULL').all().map(r => r.parent));
    return t => outcomeKey(t) === t.id || (parents.has(t.id) && !t.parent);
  };
  // The one ticket read shape (list, detail, place reply, stream). lane is always the computed lane (null when none
  // takes it); the stamp stored from the last run start is run_lane. explain is the waiting reason. An outcome
  // ticket (a goal: its own outcome, or a parent with no parent) also carries its order: its position from 0 inside its lane.
  // The shared state of a batch: the board, the head test and the explainer, built once and passed to every row.
  const placeCtx = () => ({ B: board(db, L), isHead: headTest(), why: explainer(db, L, { paused: isPaused() }), now: nowOf(db, labelOf) });
  // A repeated client key replays only the same request: the stored event must hold the same type, ticket and payload, else 409.
  const canon = v => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1)) : x);
  const sameEvent = (key, ev) => {
    const r = db.raw.prepare('SELECT type, ticket, payload FROM events WHERE key=?').get(key);
    if (r && (r.type !== ev.type || (r.ticket ?? null) !== (ev.ticket ?? null) || canon(JSON.parse(r.payload)) !== canon(ev.payload ?? {})))
      throw httpError(409, 'that key was used for another request', { code: 'idempotency_conflict' });
  };
  // line: the Done-when line of its outcome the ticket serves (null when none); now: its open run's current step, or null.
  const placed = (tickets, { B, isHead, why, now } = placeCtx()) => {
    return tickets.map(t => {
      const { lane: run_lane, ...rest } = t;
      const p = B.place.get(outcomeKey(t));
      const out = { ...rest, line: rest.line ?? null, run_lane, lane: p?.lane ?? null, explain: why(t), lines: db.lines(t.id), now: now.get(t.id) ?? null };
      if (!isHead(t)) return out;
      return p ? { ...out, order: p.pos } : out;
    });
  };
  // An outcome as the app reads it, by its outcome key (the project name under outcomeFrom 'project'): lane, order, member
  // count, review rounds, releases and children. head is its head ticket (a goal, or a parent with no parent), or null.
  const outcomeView = (key, ctx) => {
    const p = ctx.B.place.get(key);
    if (!p) return null;
    const head = p.tickets.find(t => ctx.isHead(t) && outcomeKey(t) === key) ?? null;
    const kids = head ? db.raw.prepare('SELECT id, stage, kind FROM tickets WHERE parent=?').all(head.id) : p.tickets.filter(t => t.id !== key).map(t => ({ id: t.id, stage: t.stage }));
    return { id: key, head: head?.id ?? null, lane: p.lane ?? null, order: p.pos ?? 0, members: p.tickets.length, done: p.done,
      ...(head ? placed([head], ctx)[0] : {}), id: key, lane: p.lane ?? null, order: p.pos ?? 0,
      lines: head ? db.lines(head.id) : [], rounds: head ? reviewRounds(db, head.id, null) : 0, released: head ? db.entries(head.id, 'released').map(e => e.body) : [],
      children: { total: kids.length, done: kids.filter(k => k.stage === 'done').length, ids: kids.map(k => k.id) } };
  };
  // The outcome key a path id names: an outcome row, else a head ticket's outcome key (the old way to name one); null when none.
  const outcomeKeyOf = (id, ctx) => {
    if (ctx.B.place.has(id) && db.outcome(id)) return id;
    const t = db.ticket(id);
    return t && ctx.isHead(t) ? outcomeKey(t) : null;
  };
  const updater = () => { if (!updates) throw httpError(409, 'this engine has no updater'); return updates; };
  const count = (table, where = '1=1', ...a) => db.raw.prepare(`SELECT count(*) n FROM ${table} WHERE ${where}`).get(...a).n;

  // The route table. Add a route here and in docs/openapi.json.
  const routes = [
    { method: 'GET', path: '/api/version', handler: ({ res }) => json(res, 200, { version: VERSION, api: API_VERSION }) },
    // Updates, for the app: is a newer engine out, install it now (even when auto is off), and the auto switch.
    { method: 'GET', path: '/api/update', handler: async ({ res }) => json(res, 200, await updater().status()) },
    { method: 'POST', path: '/api/update', handler: async ({ res }) => json(res, 200, await updater().run()) },
    { method: 'PUT', path: '/api/update/auto', handler: async ({ req, res }) => {
      const { auto } = await body(req);
      if (typeof auto !== 'boolean') throw httpError(400, 'auto must be true or false');
      json(res, 200, { auto: updater().setAuto(auto) });
    } },
    { method: 'GET', path: '/api/tickets', handler: ({ url, res }) => {
      const { limit, offset } = page(url, 100);
      const [where, order, args] = since(url, 'rank DESC, id');
      const ids = db.raw.prepare(`SELECT id FROM tickets WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, limit, offset).map(r => r.id);
      json(res, 200, placed(ids.map(db.ticket)), { 'x-total-count': count('tickets', where, ...args) });
    } },
    // The entries and runs are paged like every list (?limit=&offset= apply to both; default 1000 each); their totals are in
    // x-entries-count and x-runs-count.
    { method: 'GET', path: '/api/tickets/:id', handler: ({ url, params, res }) => {
      const t = db.ticket(params.id);
      if (!t) throw httpError(404, 'no ticket');
      const pg = page(url, 1000);
      json(res, 200, { ...placed([t])[0], entries: db.entries(params.id, undefined, pg), runs: db.runs('ticket=? ORDER BY started, id LIMIT ? OFFSET ?', params.id, pg.limit, pg.offset) },
        { 'x-entries-count': count('entries', 'ticket=?', params.id), 'x-runs-count': count('runs', 'ticket=?', params.id) });
    } },
    { method: 'GET', path: '/api/tickets/:id/why', handler: ({ params, res }) => {
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      const why = explain(db, params.id, L, undefined, undefined, { paused: isPaused() });
      json(res, 200, { ticket: params.id, why, explain: why });
    } },
    { method: 'POST', path: '/api/tickets/:id/notes', handler: async ({ params, req, res }) => {
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      const b = await body(req);
      if (typeof b.text !== 'string' || !b.text.trim()) throw httpError(400, 'text is required');
      const key = `ui:${typeof b.key === 'string' && b.key ? b.key : `note:${randomUUID()}`}`;
      const added = db.addEvent({ key, source: 'ui', type: 'note', ticket: params.id, payload: { text: b.text } });
      if (!added) sameEvent(key, { type: 'note', ticket: params.id, payload: { text: b.text } });
      json(res, added ? 201 : 200, { key, added });
    } },
    // The Done-when line (from 1) of its outcome a ticket serves, or null for none. Any source's ticket: the field is the engine's.
    { method: 'PUT', path: '/api/tickets/:id/line', handler: async ({ params, req, res }) => {
      const b = await body(req);
      const line = b.line;
      if (line !== null && !(Number.isInteger(line) && line >= 1)) throw httpError(400, 'line must be a whole number from 1, or null');
      const t = db.ticket(params.id);
      // A ticket the engine has not pulled yet: keep the line and apply it when the ticket arrives.
      if (!t) { db.setPendingLine(params.id, line); return json(res, 202, { pending: true }); }
      if (line !== null) {
        const outcome = t.outcome ?? t.parent;
        if (!outcome) throw httpError(400, `${t.id} has no outcome to serve`, { code: 'no_outcome' });
        if (!db.lines(outcome).some(l => l.line === line)) throw httpError(400, `${outcome} has no Done-when line ${line}`, { code: 'no_line' });
      }
      db.setLine(t.id, line);
      db.wake();
      json(res, 200, placed([db.ticket(t.id)])[0]);
    } },
    // Restart a stopped ticket: it becomes ready, so a new run can start. A repeat answers 200 again; 409 when it is done.
    { method: 'POST', path: '/api/tickets/:id/restart', handler: ({ params, res }) => {
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      // A repeat of a restart that worked (the ticket is already open) answers the ticket again.
      if (!['ready', 'running', 'waiting'].includes(db.ticket(params.id).stage) && !db.reopen(params.id, 'ui')) throw httpError(409, 'the ticket is not stopped');
      json(res, 200, placed([db.ticket(params.id)])[0]);
    } },
    // Questions as records: one row per ticket and round, with the typed body, `answered` and the answer.
    // ?state=open|answered|all (default all), ?ticket=<id>, paged (limit default 100, total in x-total-count).
    { method: 'GET', path: '/api/questions', handler: ({ url, res }) => {
      const { limit, offset } = page(url, 100);
      const state = url.searchParams.get('state') ?? 'all';
      if (!['open', 'answered', 'all'].includes(state)) throw httpError(400, 'state must be open, answered or all');
      const ticket = url.searchParams.get('ticket');
      // 'open' is the kernel's definition (the current question of a ticket with no answer of its round); 'answered' has an answer of its round.
      const openIds = db.openQuestionIds();
      const from = `FROM entries q LEFT JOIN entries a ON a.ticket=q.ticket AND a.kind='answer' AND a.round=q.round
        WHERE q.kind='question'${state === 'open' ? ` AND a.key IS NULL AND q.ticket IN (${openIds.map(() => '?').join(',') || "''"}) AND q.round = (SELECT max(round) FROM entries WHERE ticket=q.ticket AND kind='question')` : state === 'answered' ? ' AND a.key IS NOT NULL' : ''}${ticket ? ' AND q.ticket=?' : ''}`;
      const args = [...(state === 'open' ? openIds : []), ...(ticket ? [ticket] : [])];
      const rows = db.raw.prepare(`SELECT q.ticket, q.round, q.body, q.at, a.body abody, a.at aat ${from} ORDER BY q.at, q.rowid LIMIT ? OFFSET ?`).all(...args, limit, offset)
        .map(r => ({ ticket: r.ticket, round: r.round, ...JSON.parse(r.body), at: r.at, answered: r.abody != null, answer: r.abody != null ? { ...JSON.parse(r.abody), at: r.aat } : null }));
      json(res, 200, rows, { 'x-total-count': db.raw.prepare(`SELECT count(*) n ${from}`).get(...args).n });
    } },
    { method: 'POST', path: '/api/tickets/:id/answer', handler: async ({ params, req, res }) => {
      if (!db.ticket(params.id)) throw httpError(404, 'no ticket');
      const { round, choice = null, text = '' } = await body(req);
      const q = db.entries(params.id, 'question').find(e => e.round === round);
      if (!q) throw httpError(409, 'no question in that round');
      if (choice !== null && !q.body.choices?.some(c => (c.label ?? c) === choice)) throw httpError(400, 'choice is not one the question offers');
      if (typeof text !== 'string' || (choice === null && !text.trim())) throw httpError(400, 'a choice or text is required');
      const added = answer(db, params.id, { round, choice, text });
      if (added) return json(res, 201, { round, added });
      // The round has its answer: the same request is a replay (200, with the stored answer); another answer is 409, not dropped in silence.
      const a = db.entries(params.id, 'answer').find(e => e.round === round);
      if (a && (a.body.choice ?? null) !== choice) throw httpError(409, 'the round already has a different answer', { code: 'answer_conflict', details: { round, answer: { choice: a.body.choice ?? null, text: a.body.text ?? '' } } });
      if (a && (a.body.text ?? '') !== text) throw httpError(409, 'the round already has a different answer', { code: 'answer_conflict', details: { round, answer: { choice: a.body.choice ?? null, text: a.body.text ?? '' } } });
      json(res, 200, { round, added, answer: a ? { choice: a.body.choice ?? null, text: a.body.text ?? '', at: a.at } : null });
    } },
    { method: 'GET', path: '/api/blobs/:hash', handler: ({ params, res }) => {
      const b = db.blob(params.hash);
      if (!b) throw httpError(404, 'no blob');
      // Content-addressed: the bytes behind a hash never change.
      // Only raster pictures show in the browser; any other type (svg, html, ...) downloads, and a sandbox CSP and nosniff stop script on this origin.
      const inline = /^image\/(png|jpeg|gif|webp)$/.test(b.type);
      res.writeHead(200, { 'content-type': b.type, 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox', ...(inline ? {} : { 'content-disposition': 'attachment' }) });
      res.end(b.data);
    } },
    { method: 'GET', path: '/api/runs', handler: ({ url, res }) => {
      const { limit, offset } = page(url, 200);
      const [where, order, args] = since(url, 'started DESC, id');
      json(res, 200, db.runs(`${where} ORDER BY ${order} LIMIT ? OFFSET ?`, ...args, limit, offset), { 'x-total-count': count('runs', where, ...args) });
    } },
    { method: 'GET', path: '/api/runs/:id', handler: ({ params, res }) => {
      const r = record(params.id);
      if (!r) throw httpError(404, 'no run');
      json(res, 200, r);
    } },
    { method: 'POST', path: '/api/runs/:id/cancel', handler: ({ params, res }) => {
      cancelRun(db, params.id);
      json(res, 200, record(params.id)); // the same run a read of it gives
    } },
    { method: 'GET', path: '/api/lanes', handler: ({ res }) => json(res, 200, laneView()) },
    // Save the lanes and pools: the body is GET /api/lanes without used. A value in two lanes or mixed key kinds is a 400.
    { method: 'PUT', path: '/api/lanes', handler: async ({ req, res }) => {
      if (!configFile) throw httpError(409, 'no config file');
      L = saveLanes(configFile, await body(req));
      watcher.config();
      json(res, 200, laneView());
    } },
    // Set one lane's or pool's mode (live, plan-only, off) in the config file. Body: { mode, force? }.
    // Going live from another mode needs the lane's cutover gate met, or force: true (recorded as an override).
    { method: 'POST', path: '/api/lanes/:id', handler: async ({ params, req, res }) => {
      const { mode, force } = await body(req);
      if (!MODES.includes(mode)) throw httpError(400, `mode must be one of ${MODES.join(', ')}`);
      const lane = [...L.lanes, ...L.pools].find(l => l.id === params.id);
      if (!lane) throw httpError(404, 'no lane or pool');
      if (!configFile) throw httpError(409, 'no config file');
      const d = decideLaneMode(db, lane, mode, { cutover, force: force === true, by: 'api' });
      if (!d.ok) throw httpError(409, `lane ${lane.id} has not met its cutover gate: ${d.gate.why.join('; ')}`, { code: 'cutover_gate', details: d.gate });
      lane.mode = setLaneMode(configFile, params.id, mode).mode; // the config reload brings the same; the answer shows it now
      watcher.config();
      json(res, 200, laneView());
    } },
    // Every outcome (a row of the outcomes table that has tickets), in its order. Read one with GET /api/outcomes/:id.
    // Paged like every list (?limit=&offset=, default 100; x-total-count). The board and the explainer are built once per request.
    { method: 'GET', path: '/api/outcomes', handler: ({ url, res }) => {
      const { limit, offset } = page(url, 100);
      const ctx = placeCtx();
      const all = db.outcomes().filter(o => ctx.B.place.has(o.id));
      json(res, 200, all.slice(offset, offset + limit).map(o => outcomeView(o.id, ctx)), { 'x-total-count': all.length });
    } },
    // The id is the outcome key; a head ticket's id reads its outcome too.
    { method: 'GET', path: '/api/outcomes/:id', handler: ({ params, res }) => {
      const ctx = placeCtx(), key = outcomeKeyOf(params.id, ctx);
      if (key === null) throw httpError(404, 'no outcome');
      json(res, 200, outcomeView(key, ctx));
    } },
    // Place an outcome in its lane. Body: { before: <id> } or { after: <id> } moves it next to that outcome of the same lane in one
    // write (the page's drag); { order } sets the raw sort key (an older door). Waves are gone: a body with wave is refused.
    { method: 'PUT', path: '/api/outcomes/:id/place', handler: async ({ params, req, res }) => {
      const b = await body(req);
      if (b.wave !== undefined) throw httpError(400, 'waves are removed; send { before } or { after }, or { order }');
      const rel = ['before', 'after'].filter(k => b[k] !== undefined);
      if (rel.length > 1 || (rel.length && b.order !== undefined)) throw httpError(400, 'send one of before, after or order');
      if (!rel.length) {
        if (b.order === undefined) throw httpError(400, 'order, before or after is required');
        if (!Number.isInteger(b.order)) throw httpError(400, 'order must be a whole number');
        if (b.order < 0 || b.order > 9999) throw httpError(400, 'order must be 0 to 9999');
      }
      const ctx = placeCtx();
      const key = outcomeKeyOf(params.id, ctx);
      if (key === null) throw httpError(404, 'no outcome');
      if (rel.length) {
        const target = typeof b[rel[0]] === 'string' ? outcomeKeyOf(b[rel[0]], ctx) : null;
        if (target === null) throw httpError(404, `no outcome for ${rel[0]}`);
        if (target === key) throw httpError(400, `${rel[0]} must name another outcome`);
        const lane = ctx.B.place.get(key).lane;
        if (ctx.B.place.get(target).lane !== lane) throw httpError(400, `${rel[0]} must name an outcome of the same lane`);
        const ids = [...ctx.B.place.values()].filter(p => p.lane === lane && p.id !== key).sort((x, y) => x.pos - y.pos).map(p => p.id);
        ids.splice(ids.indexOf(target) + (rel[0] === 'after' ? 1 : 0), 0, key);
        db.reorderOutcomes(ids);
      } else if (!db.placeOutcome(key, { order: b.order })) throw httpError(404, 'no outcome');
      db.wake();
      json(res, 200, outcomeView(key, placeCtx())); // the same view GET /api/outcomes/:id gives
    } },
    { method: 'GET', path: '/api/next', handler: ({ url, res }) => {
      const { limit, offset } = page(url, 1000);
      const all = schedule(db, L, { paused: isPaused() }).live.map(x => ({ ticket: x.ticket.id, lane: x.lane }));
      json(res, 200, all.slice(offset, offset + limit), { 'x-total-count': all.length });
    } },
    { method: 'GET', path: '/api/alarms', handler: ({ url, res }) => {
      const { limit, offset } = page(url, 1000);
      const all = db.alarms();
      json(res, 200, all.slice(offset, offset + limit), { 'x-total-count': all.length });
    } },
    { method: 'GET', path: '/api/stats', handler: ({ res }) => json(res, 200, stats()) },
    { method: 'GET', path: '/api/stream', handler: ({ req, res }) => {
      if (watcher.full()) throw httpError(503, 'too many stream clients');
      const last = req.headers['last-event-id'] || new URL(req.url, 'http://x').searchParams.get('since') || null;
      if (last !== null && (!/^\d+$/.test(last))) throw httpError(400, 'Last-Event-ID and since must be a change number, 0 or more');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      watcher.add(res, last === null ? null : Number(last));
    } },
    // A typed goal: a parent ticket that runs the outcome review. Body: { text, repo?, key? }; key or the Idempotency-Key header makes a retry return the same goal.
    { method: 'POST', path: '/api/goals', handler: async ({ req, res }) => {
      const b = await body(req);
      // A client key (body.key or the Idempotency-Key header) makes a retry safe: a repeat returns the goal it made, status 200.
      const hk = req.headers['idempotency-key'];
      const ck = typeof b.key === 'string' && b.key ? b.key : typeof hk === 'string' && hk ? hk : null;
      const evKey = ck ? `goal:key:${ck}` : null;
      const seen = evKey ? db.raw.prepare('SELECT ticket FROM events WHERE key=?').get(evKey) : null;
      if (seen?.ticket && db.ticket(seen.ticket)) {
        const then = db.raw.prepare('SELECT payload FROM events WHERE key=?').get(evKey);
        const was = JSON.parse(then.payload);
        // A goal made before the payload held its request has none to compare: that key replays as it did.
        if (typeof was.text === 'string' && (was.text !== (typeof b.text === 'string' ? b.text.trim() : b.text) || (was.repo ?? null) !== (typeof b.repo === 'string' && b.repo ? b.repo : null))) throw httpError(409, 'that key was used for another goal', { code: 'idempotency_conflict' });
        return json(res, 200, placed([db.ticket(seen.ticket)])[0]);
      }
      const t = addGoal(db, { text: b.text, repo: typeof b.repo === 'string' && b.repo ? b.repo : null }, { repos, source: 'ui', key: evKey, job: outcomeJob });
      json(res, 201, placed([db.ticket(t.id) ?? t])[0]);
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
      if (status != null && !['proposed', 'kept', 'retired'].includes(status)) throw httpError(400, 'status must be proposed, kept or retired');
      let l;
      try { l = db.setLesson(params.id, status, typeof text === 'string' ? text.trim() || null : null); }
      catch (e) { if (e.refusal) throw httpError(400, e.message); throw e; }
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
      const saved = saveSettings(configFile, await body(req));
      if (pausedNow !== undefined) pausedNow = saved.paused;
      onSettings(saved); // the controller takes the pause at once: a reload that fails on an unrelated file must not drop it
      watcher.config();
      json(res, 200, saved);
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
    // The app's door: its events always carry source 'ui' and only the types the controller acts on (a restart, a place
    // or a goal has its own route: a type accepted here with no handler would answer 200 and do nothing). A tracker or capacity event
    // (ticket.done, capacity) comes only from its adapter, so this door cannot forge tracker truth.
    { method: 'POST', path: '/api/events', handler: async ({ req, res }) => {
      const ev = await body(req);
      if (!UI_EVENT_TYPES.includes(ev?.type)) throw httpError(400, `type must be one of: ${UI_EVENT_TYPES.join(', ')}`);
      // Its key is namespaced, so it cannot collide with a tracker event's key (linear:ID:ts) and swallow it, and its
      // payload is checked per type, so a bad one is refused here, not dead-lettered by the controller later.
      if (typeof ev.key !== 'string' || !ev.key) throw httpError(400, 'key is required');
      const p = ev.payload;
      if (ev.type === 'ticket.upsert') {
        if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.id !== 'string' || !p.id) throw httpError(400, 'payload.id is required');
        const bad = Object.keys(p).filter(k => !UI_TICKET_FIELDS.includes(k));
        if (bad.length) throw httpError(400, `payload may not set: ${bad.join(', ')}`);
        if (p.intent !== undefined && !['open', 'held', 'closed', 'cancelled'].includes(p.intent)) throw httpError(400, 'intent must be one of: open, held, closed, cancelled');
        try { assertValid('ticket', { ...p, source: 'ui' }); } catch (e) { throw httpError(400, e.message, { details: e.errors }); }
        // A ticket a tracker (or any other source) owns is that source's truth: this door only makes and edits the app's own.
        const own = db.ticket(p.id);
        if (own && !['ui', 'cli', 'local'].includes(own.source)) throw httpError(409, `${p.id} is owned by ${own.source}`, { code: 'ticket_owned' });
      }
      if (ev.type === 'note' && (typeof p?.text !== 'string' || typeof ev.ticket !== 'string' || !ev.ticket)) throw httpError(400, 'a note needs a text and a ticket');
      if (ev.type === 'note' && !db.ticket(ev.ticket)) throw httpError(404, 'no ticket');
      const added = db.addEvent({ ...ev, key: `ui:${ev.key}`, source: 'ui' });
      if (!added) sameEvent(`ui:${ev.key}`, ev);
      json(res, added ? 201 : 200, { added });
    } },
  ];
  // The routes that call a model or start a process: each has a deadline (504 when it passes), an abort signal that
  // fires when the client leaves or the deadline passes, and a share of a small in-flight limit per class, model or process (429 above it).
  const MODEL = limits.model ?? 200_000, PROC = limits.process ?? 30_000;
  const guards = new Map([['POST /api/planner', ['model', MODEL]], ['POST /api/planner/stream', ['model', MODEL]], ['GET /api/integrations', ['process', PROC]],
    ['POST /api/integrations/:id/install', ['process', limits.install ?? 6 * 60_000]], ['GET /api/roles', ['process', PROC]], ['POST /api/roles/:role', ['process', PROC]]]);
  // Each class (model calls, process routes) has its own in-flight count, so slow planner calls cannot take every
  // slot and lock the cheap settings reads out.
  const maxBusy = limits.busy ?? 4;
  const busyBy = { model: 0, process: 0 };
  const guarded = async ([cls, ms], handler, ctx) => {
    if (busyBy[cls] >= maxBusy) return fail(ctx.res, httpError(429, 'busy', { code: 'busy' }), { 'retry-after': '5' });
    busyBy[cls]++;
    const ac = new AbortController();
    const left = () => { if (!ctx.res.writableEnded) ac.abort(httpError(499, 'client left')); };
    ctx.res.on('close', left);
    const timer = setTimeout(() => ac.abort(httpError(504, 'timed out')), ms);
    const stop = new Promise((_, no) => ac.signal.addEventListener('abort', () => no(ac.signal.reason), { once: true }));
    stop.catch(() => {});
    const work = handler({ ...ctx, signal: ac.signal });
    work.catch(() => {}); // when the deadline wins, a late failure of the work is not reported again
    try { return await Promise.race([work, stop]); }
    finally { clearTimeout(timer); ctx.res.off('close', left); busyBy[cls]--; if (!ac.signal.aborted) ac.abort(); }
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
      lanes: [...L.lanes, ...L.pools].map(l => ({ id: l.id, used: used[l.id] ?? 0, slots: l.slots })),
      slots: { used: running.length, total: L.total },
      capacity_until: capacityUntil(), // the time every account is exhausted until, or null
      guard: db.meta('guard_reason') ?? null, // why new runs wait: busy (CPU or memory) or low disk, or null
      claim_to_done: { last5: group(done.slice(0, 5)), prev5: group(done.slice(5, 10)) },
      // Each stopped ticket with its stop: the kind, the owner's class and the error of its last finding.
      stopped: db.raw.prepare(`SELECT id FROM tickets WHERE stage='stopped' ORDER BY updated DESC, id`).all().map(({ id }) => {
        const { kind = null, class: cls = null, error = null } = db.entries(id, 'finding').at(-1)?.body ?? {};
        return { id, kind, class: cls, error };
      }),
      ...(trackerHealth(db) && { tracker: trackerHealth(db) }),
    };
  }

  function allowOrigin(origin, host) {
    if (!origin) return null;
    return origin === `http://${host}` || cors.includes(origin) || cors.includes('*') ? origin : null;
  }
  // Constant-time compare, so the reply time does not leak the token.
  function tokenOk(header) {
    const want = Buffer.from(`Bearer ${token}`), got = Buffer.from(String(header ?? ''));
    return got.length === want.length && timingSafeEqual(got, want);
  }

  const server = createServer(async (req, res) => {
    let p = '';
    try {
      const url = parseUrl(req.url);
      p = url.pathname;
      if (p.startsWith('/hooks/') && req.method === 'POST') return await hooks(req, res, p.slice(7));
      if (!LOOPBACK_HOST.test(req.headers.host ?? '')) return fail(res, httpError(403, 'host not allowed'));
      if (p.startsWith('/api/')) {
        const origin = allowOrigin(req.headers.origin, req.headers.host);
        if (origin) {
          res.setHeader('access-control-allow-origin', origin);
          res.setHeader('vary', 'origin');
          res.setHeader('access-control-expose-headers', 'x-total-count');
        }
        if (req.method === 'OPTIONS') {
          if (origin) {
            res.setHeader('access-control-allow-methods', 'GET, POST, PUT, OPTIONS');
            res.setHeader('access-control-allow-headers', 'authorization, content-type, idempotency-key, last-event-id');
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
        // With a token set, every /api/ route needs it, reads included; only the version probe and a blob (its SHA-256 is the capability, so a link in a comment or an <img> works) are open.
        if (token && !(req.method === 'GET' && (p === '/api/version' || /^\/api\/blobs\/[^/]+$/.test(p))) && !tokenOk(req.headers.authorization ?? (p === '/api/stream' && url.searchParams.has('token') ? `Bearer ${url.searchParams.get('token')}` : ''))) return fail(res, httpError(401, 'token missing or wrong'));
        const params = Object.fromEntries(Object.entries(hit.m.groups ?? {}).map(([k, v]) => [k, decodeParam(v)]));
        const guard = guards.get(`${hit.r.method} ${hit.r.path}`);
        return await (guard ? guarded(guard, hit.r.handler, { req, res, url, params }) : hit.r.handler({ req, res, url, params }));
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
      let data = await readFile(file);
      // The page the engine serves gets the token, so its own script can call the API; a page on another origin cannot read it.
      if (token && file === join(root, 'index.html')) data = Buffer.from(String(data).replace(/<\/head>/i, `<meta name="of-token" content="${token}"></head>`));
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(data);
    } catch (e) {
      // A thrown error with a 4xx status (a config check, an upload limit, a bad target) is a client error; anything else is a 500 whose text stays in the log.
      const api = e.apiError ? e : e.status >= 400 && e.status < 500 ? httpError(e.status, e.message, { code: /^[a-z_]+$/.test(e.code) ? e.code : undefined, details: e.details }) : e instanceof URIError || e.errors ? httpError(400, e.message, { details: e.errors }) : null;
      if (!api) log('api error', req.method, p, e);
      if (res.headersSent || res.writableEnded) return res.end();
      fail(res, api ?? httpError(500, 'internal error'));
    }
  });
  // A socket or parse error from one client must not reach the process: the API shares it with the controller.
  server.on('clientError', (_e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy(); });
  // A config reload hands over new lanes and pools.
  server.changed = () => watcher.config(); // the controller's pause or guard reason changed (it is a meta write: no row sends a frame)
  server.configure = next => { if (next.paused !== undefined) pausedNow = next.paused === true; L = layoutOf(next.lanes ?? [], next.slots, next.pools ?? []); watcher.config(); };
  server.routes = [...routes.map(({ method, path }) => ({ method, path })), ...hooks.names.map(n => ({ method: 'POST', path: `/hooks/${n}` }))];
  const close = server.close.bind(server);
  server.close = cb => { watcher.close(); return close(cb); };
  return server;
}
