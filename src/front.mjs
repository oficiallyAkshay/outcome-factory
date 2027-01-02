// The front process: it owns the port. It serves the page files, the reads and the stream, and passes saves, and every read that
// must stay with the engine, on over a local socket (the `reader` change of the trial guard, src/trial.mjs).
//
// Its answering thread only sends bytes that are ready. A helper thread (src/front-helper.mjs) with its own read-only connection works
// out the next answers after a change and hands them over whole. A read of a list never waits for that work: it gets the last ready
// answer with its true change number (x-change), and the first read of a list, which has none yet, is passed on to the engine. A read
// of one ticket is kept the same way, but sent only when it is not older than the last save passed through; a read of a run or a
// question goes to the engine and so to the database, which already holds every save. A save's answer carries its change number, and the helper is woken as that answer passes through.
//
// The checks stay as strict as the engine's. The front refuses at once a request to /api/ with no token (a request with a token it
// cannot judge, such as a job's own, goes on to the engine, which judges it again) and a write from a page of another origin than the
// one it names. A request through a proxy, or for another Host, is passed on and the engine refuses or admits it as it does today.
import { fileToken } from './claim.mjs';
import { hedgedSave } from './hedged-save.mjs';
import { createServer, request } from 'node:http';
import { Worker } from 'node:worker_threads';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readFile, realpath, stat } from 'node:fs/promises';
import { typeOfPage } from './pages.mjs';
import { join, relative, isAbsolute, sep } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Agent } from 'node:http';
import { backoff } from './until.mjs';

export const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
// A header only a proxy adds: a request that carries one, or names another Host, came through a proxy.
export const PROXY_HEADER = /^(forwarded|via|x-real-ip|x-forwarded-.+|tailscale-.+)$/;
// The reads the front keeps: lists. A route with an :id in it is a read of one thing and is never kept.
const KEPT = /^\/api\/(tickets|questions|runs|lanes|next|stats|throughput|meters|cells)$/;
// One ticket (a read of a ticket by its id) is kept too, in its own small set, and sent only when its change number is not older than the
// newest save this front passed on: a window that saved a ticket and reads it again never gets the answer from before.
const KEPT_TICKET = /^\/api\/tickets\/[^/]+$/;
// The why of a ticket is held and warmed as a ticket is: it moves with the ticket, and is worked out from the database alone.
const TICKET_SIDE = /^\/api\/tickets\/[^/?]+\/(ci|proofs)$/; // the checks and the proofs of one ticket are answered by the ticket reader, never behind a list build
const HELD_TICKET = /^\/api\/tickets\/[^/]+(\/why)?$/;
// The reads the engine's busy thread made slow at 4 or more jobs: the reader thread answers them, by any query, from the database alone.
// Every other read route that answers from the database alone (src/read-routes.mjs) goes there too: lessons, metrics, one run,
// the why and the proof of a ticket, the chats, a question's page, a stream's layout. Only a preview, a stream, the version and the files stay out.
const READER_LISTS = /^\/api\/(config|stats|runs(\/[^/]+)?|questions|meters|cells|lanes|next|lessons|not-now|metrics|waiting|tickets\/[^/]+\/(why|ci|proofs|lines\/[^/]+\/proof)|outcomes\/[^/]+\/lines|streams\/[^/]+\/layout|chats\/(contracts|[^/]+\/[^/]+)|questions\/[^/]+\/chat|questions\/[^/]+\/[^/]+\/page)$/;
// The room each thread of the front process has for objects. Node 24 gives every thread 192 MB for new ones (Node 22: 48 MB), which the
// threads fill with long lists before they clean up: the reader trial of a 6,400-ticket board passed its 1 GB limit on Linux (2026-12-30).
// 16 MB for new objects and 256 MB in all hold the trial near 850 MB on Node 22 (it held about 960 MB with 48 MB and no cap).
const READERS = 4, THREAD_LIMITS = { maxYoungGenerationSizeMb: 16, maxOldGenerationSizeMb: 256 };
// A ticket that holds a preview is read from the engine: the preview's state lives in the engine's memory and moves with no change in the database.
// A preview that runs has its state in the question's `preview` object beside the commit (a stored one holds the commit alone).
const RUNNING_PREVIEW = /"preview":\{[^{}]*"state":/;
const MAX_TICKETS = 40;
// A read waits at most READ_MS for the reader thread, and a ticket read whose kept answer is older than the last save waits at most
// FRESH_MS for the helper's newer one. After that the engine is asked, and the read waits for it (SILENT_MS at most).
const READ_MS = 4000, FRESH_MS = 400, RETRY_MS = 1500; // RETRY_MS: how long the second list reader has to answer a list read the first one failed
// The engine is away when its socket takes no call, or when it took one and said nothing for SILENT_MS. Busy is not away: its one thread
// is held for seconds at a time on a large board, and a call waits and is answered then. With 2 s for the probe and 5 s for a call, a
// freeze of 2.6 s refused 31 reads at once and the window said "Not answering" (live 2026-12-30).
const SILENT_MS = 30_000;
// Open routes: no token needed (the engine decides the rest).
const OPEN = /^\/api\/(version|blobs\/[^/]+|notes\/pictures\/[^/]+\/[^/]+)$/;
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer']);
// The reads the window makes first, kept from the start so its first read of each is ready data too, never a pass of the engine.
const SEEDS = ['/api/throughput', '/api/lanes', '/api/next', '/api/stats', '/api/runs?limit=200', '/api/questions?state=open&limit=1000', '/api/tickets?limit=500&offset=0',
  // The other forms of the ticket list the window reads: each is ready bytes from the start (the whole list is not: at 6,400 tickets its copy is over the memory limit), so a board pass that holds the reader threads never delays its first read.
  '/api/tickets?limit=1', '/api/tickets?closed=short&limit=1000&offset=0'];
// The sums of the window (stats, cells, next, lanes, questions, runs) are kept in the front's own thread too: the reader threads work them out, and
// the front sends a copy no older than SUM_STALE_MS (and no older than the last save it passed on) from memory, so a read never waits behind the
// 170 to 270 ms a sum takes on a reader thread's loop, or behind any other work that thread or the engine holds. It asks the reader for a newer one
// once the copy is SUM_FRESH_MS old. The meters are kept by the clock alone (they hold readings of the machine): never older than SUM_STALE_MS.
const SUM_ROUTES = /^\/api\/(stats|cells|next|lanes|questions|runs|meters|config)(\?|$)/, TIMED_SUM = /^\/api\/meters(\?|$)/, SUM_STALE_MS = 1000, SUM_FRESH_MS = 300, MAX_SUMS = 32;
// A held copy is sent while it is no older than SUM_HOLD_MS (METER_HOLD_MS for the meters), and a newer one is asked of the reader at once: a reader
// that is busy with a board pass (seconds at 4 or more jobs on a busy machine) never holds a read. A copy behind the front's newest save is sent
// only while it is no older than SUM_BEHIND_MS (a sum is no read of what the window just saved). A ticket the window read is held the same way,
// up to TICKET_HOLD_MS, and is never behind the newest save of that ticket (or of its outcome) that this front passed on.
const SUM_HOLD_MS = 10_000, METER_HOLD_MS = 5000, SUM_BEHIND_MS = 2000, TICKET_HOLD_MS = 6000, MAX_HELD_TICKETS = 64, MAX_FENCES = 256, LIST_HOLD_MS = 3000, LIST_HEDGE_MS = 30, LIST_EVERY_MS = 1000, LIST_PING_MS = 30_000, TICKET_WARM_MS = 5 * 60_000, TICKET_RECENT_MS = 30_000, TICKET_IDLE_MS = 2000, WARM_TICKETS_PER_TICK = 8;
// A sum the window read in the last 5 minutes is kept warm; one it has not read since is left to go cold (a board that no window reads is never worked out).
const SUM_WARM_MS = 5 * 60_000, SAVED_WAIT_MS = 40; // how long the first settings read after a save waits for a reader before it takes the save's own copy
// A reader thread that is held for longer than the holds above (a board pass on a busy machine, 2.2 to 5 s live at 4 or more jobs, 2026-12-31) leaves a copy
// older than its hold, and the read then waited for that reader. While the newest ask of a sum has had no answer, the copy is sent up to STALL_HOLD_MS old, marked stale as any copy from memory is.
const STALL_HOLD_MS = 5 * 60_000;
// A read that comes after a quiet time (no warm ask kept the copy young) is answered from a copy up to QUIET_HOLD_MS old (METER_QUIET_MS for the meters) while a newer one is asked
// of the reader, never from a wait for the reader: slow reads at 4 or more jobs were the first read after a gap (cells and meters 0.8 to 2.1 s, 2026-12-31).
const QUIET_HOLD_MS = 60_000, METER_QUIET_MS = 15_000;
// The meters are kept warm by the clock too: asked of their reader every METER_WARM_MS while a window reads them, so a window that wakes after a quiet
// time (or a reader that is held for seconds) never finds a reading older than the hold and waits on the reader (2.2 s live, 2026-12-31).
const METER_WARM_MS = 500;
// The sums the window reads first are kept warm for as long as the front runs, not only for the 5 minutes after a window read them: a window that wakes after a
// longer quiet time found them cold and waited for the reader's first pass (2.2 s live for cells and meters, 2026-12-31). While no window reads them they are
// asked of the reader every SUM_IDLE_MS (inside the holds above), not every SUM_FRESH_MS.
const ALWAYS_WARM = ['/api/cells', '/api/meters', '/api/stats', '/api/next', '/api/lanes', '/api/config'], SUM_IDLE_MS = 4000, CONFIG_IDLE_MS = 1000; // the settings too: a copy of them is sent only while it is young (SUM_BEHIND_MS), so they are asked again sooner
// The reads that only the engine can answer (it runs a tool, asks the tracker or the release feed): the front keeps the engine's last answer to each and sends
// it at once while it is no older than ENGINE_HOLD_MS, asking the engine for a newer one in the background once it is ENGINE_FRESH_MS old. The window then
// never waits on the engine's busy thread for them (integrations: 100 ms at 8 jobs, the others 10 to 250 ms live).
// A refusal that is the same until the setup changes (409 no tracker, 501 not available here) is kept too, but for 5 s only, so a setup made at once is seen. The alive read says
// how old the engine's last pass is: a copy of it is sent only while it is no older than 3 s. Before this, the fixture's roles, statuses and notes (all refusals) and alive
// waited on the engine's busy thread in 3 windows in a row (the reads of the load test, 2026-12-31).
// The checks of a ticket's pull request (tickets/:id/ci) are kept too, one copy for each ticket: the engine asks GitHub for them, which took seconds or failed (up to 6 s, 23 of 23 failed in the window's reads).
// The checks of a ticket's pull request are answered by the reader (ENGINE_KEPT below keeps them only while no reader is up) from the copy the engine keeps in the database. A copy that is stale (or not made yet) makes the
// front ask the engine once in ENGINE_FRESH_MS, and the answer of that ask is not waited for: the engine asks GitHub in the background and stores the new copy.
const CI_READ = /^\/api\/tickets\/[^/?]+\/ci$/;
const ENGINE_KEPT = /^\/api\/(integrations|roles|statuses|notes|phone|alive|tickets\/[^/?]+\/ci)$/, ENGINE_HOLD_MS = 60_000, ENGINE_FRESH_MS = 5000, MAX_ENGINE_KEPT = 64, ENGINE_REFUSAL_MS = 5000, ENGINE_REFUSALS = new Set([409, 501]);
const engineHold = (key, e) => /^\/api\/alive(\?|$)/.test(key) ? { hold: 3000, fresh: 1000 } : e.status === 200 ? { hold: ENGINE_HOLD_MS, fresh: ENGINE_FRESH_MS } : { hold: ENGINE_REFUSAL_MS, fresh: 2000 };
// The settings read (GET /api/config) is a sum too: the reader answered it behind its other lists (2.7 s to 8 s live at 4 or more jobs, 2026-12-31). A save of the
// settings drops the copy, and a copy asked for before that save is never kept.
// A sum read the reader could not answer in time is sent from the last copy the front holds (up to this old, marked stale) before the engine is asked: the engine's busy thread took 1 to 5 s for each (live, 2027-01-01).
// The reads the reader answers: each is reported with the process that answered it, fast or slow (the engine's fast ones too, for the alarm).
const REPORTED_ROUTES = /^\/api\/(stats|runs|cells|questions|meters|config|next|lanes|tickets|tickets\/[^/]+)$/;
const SUM_LAST_RESORT_MS = 10 * 60_000;
const CONFIG_READ = /^\/api\/config(\?|$)/;
// A read that fails (a 5xx answer) or that the window gives up before it is answered is a slow read: the front tells the engine of it as a window time row, with the
// process that answered, so a read that never finishes in the window's own timing still counts. The window's own rows hold the reads that were answered.
const REPORT_EVERY_MS = 1000, MAX_REPORT = 200, SLOW_READ_MS = 100, SLOW_SAVE_MS = 1000;
const readName = p => `GET ${p.replace(/^\/api\//, '').split('/').map(x => (/[\d%A-Z]/.test(x) ? '{id}' : x)).join('/')}`.slice(0, 84);
// The pages of the ticket list after the first: once a page of the window's size is full, the next page is kept from the start too (up to MAX_SEED_PAGES), so the
// first read of each page after a front restart is ready data, never a pass of the engine (6,400 tickets are 13 pages of 500).
const SEED_PAGE = /^\/api\/tickets\?(closed=short&)?limit=(\d+)&offset=(\d+)$/, MAX_SEED_PAGES = 20;
// A page of the ticket list the front has read is held too (up to MAX_HELD_LISTS forms): a reader that is busy, building or fails still answers it from what the front holds, never a fall-back to the engine
// (103 of the slow list reads at 4 or more jobs, 2026-12-31). A copy is never behind a save this front passed on for the window, unless it is no older than LIST_BEHIND_MS.
const MAX_HELD_LISTS = 40, LIST_BEHIND_MS = 2000, HELD_LIST = /^\/api\/tickets\?/;
// A read passed to the engine that has held nothing back for HELD_ENGINE_MS, or that finds the engine away, is answered from the copy the front holds (marked stale),
// never left to wait until the window gives it up (8.5 s live at 4 or more jobs, 2027-01-01).
const HELD_ENGINE_MS = 1500;
const FIRST_TICKETS = 24, MAX_KEPT = 24, KEEP_UNUSED_MS = 10 * 60_000;

const clean = h => Object.fromEntries(Object.entries(h).filter(([k]) => !HOP.has(k) && k !== 'content-length'));
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export function createFront({ socket, token, db = null, web = null, api = {}, ticketReader = true, everyMs = 250, minGapMs = 250, sampleMs = 60_000, slowGapMs = 5000, silentMs = SILENT_MS, readMs = READ_MS, freshMs = FRESH_MS, saveMs = 1000, probeMs = 1000, readerOn = () => true, onReading = () => {}, log = console.error } = {}) {
  const waiting = new Map(); // key -> callbacks of reads that wait for a newer ready answer
  const heldLists = new Map(), heldTickets = new Map(), savedBy = new Map(); // a read of one ticket, by its address; the change of the newest save passed on for each ticket or outcome
  let configSavedAt = 0; // when the newest save of the settings was answered
  const lostReads = []; // rows of reads that failed or were given up, not yet told to the engine
  const sumKept = new Map(), sumAsking = new Set(); // address -> { at, change, status, headers, body }; addresses being asked of the reader
  const engineKept = new Map(), engineAsking = new Set(); // address -> { at, status, headers, body }; addresses being asked of the engine
  const kept = new Map(); // key -> { path, status, headers, body, change, used } (ready answers, swapped in whole)
  const seedPages = new Set(); // the later pages of the ticket list, kept from the start
  // A full page of the ticket list asks for the next page to be kept too. The body is read only when the next page is not kept yet.
  const nextPage = key => {
    const m = SEED_PAGE.exec(key);
    if (!m || (!SEEDS.includes(key) && !seedPages.has(key))) return;
    const limit = Number(m[2]), offset = Number(m[3]), next = `/api/tickets?${m[1] ?? ''}limit=${limit}&offset=${offset + limit}`;
    if (!limit || seedPages.has(next) || offset / limit + 1 >= MAX_SEED_PAGES) return;
    let rows; try { rows = JSON.parse(kept.get(key).body.toString()); } catch { return; }
    if (!Array.isArray(rows) || rows.length < limit) return;
    seedPages.add(next); helper?.postMessage({ type: 'want', key: next, path: next });
  };
  let helper = null, saved = 0, ownSaved = 0, root = null, away = 0, lastFail = 0; // away: since when the engine has not answered (0: it answers)
  // The ticket reader (src/front-ticket.mjs): a thread of its own that answers a read of one ticket from the database alone.
  // Four threads: the first answers a read of one ticket, the second the sums of the board (stats, cells, lanes, next: one board build for the four,
  // where a thread each built it four times and took the cores of the machine), the third the other lists, the fourth the meters (a short read of the
  // machine, never held behind a list that is being worked out). The sums are kept in the front's own thread, so a sum that takes its time never holds
  // a read. A thread that is down leaves its reads to one that is up. A thread that builds the board holds its own copy of it (100 to 200 MB at
  // 10,500 tickets), so there are no more of them. The whole ticket list stays the engine's: it needs over 500 MB, and the engine works the same
  // rows out for its stream.
  const slots = Array.from({ length: ticketReader ? READERS : 0 }, () => ({ worker: null, socket: null, up: false, fails: 0 }));
  let readerDir = null, readerStarts = 0, closing = false, helperFails = 0;
  const readerUp = () => slots[0]?.up === true;
  const slotFor = p => { const w = HELD_TICKET.test(p.split('?')[0]) || TICKET_SIDE.test(p) ? 0 : /^\/api\/(stats|cells|lanes|next|waiting)$/.test(p) ? 1 : p === '/api/meters' ? 3 : 2; return slots[w].up ? slots[w] : slots.find(x => x.up) ?? null; };
  const readerAgent = new Agent({ keepAlive: true, maxSockets: 16 });
  let helperGone = Promise.resolve(); // settles when the helper thread has ended (and its message port with it)
  const awayHeaders = () => (away ? { 'x-engine-away': 'true', 'x-engine-away-since': new Date(away).toISOString() } : {});
  let versionRead = null; // { headers, body, at }: the engine's own answer to the last probe
  const gone = e => { lastFail = Date.now(); if (!away) away = lastFail; versionRead = null; return e; };
  // A call this front ended itself (the asker left, a save past its own limit) says nothing of the engine.
  const cut = (up, why) => up.destroy(Object.assign(new Error(why), { cut: true }));
  const failed = e => (e.cut ? e : gone(e));
  const down = () => away && Date.now() - lastFail < Math.max(1000, probeMs * 3); // the engine failed lately: a call that needs it is refused at once
  // The engine's answer must start within silentMs. An engine that hangs (its one thread busy) accepts a call and never answers: without this the call waits for the window's own limit (300 s).
  // A save (PUT, PATCH, DELETE) is held for saveMs only: an engine that is restarting or busy accepts it and says nothing, and a window that waits
  // tens of seconds cannot put the old value back. Past saveMs the save is refused with its reason (503, `saveRefused`); the window sends it again.
  // A POST that saves a value (an answer, a note, a pick, a stream's mode, slots or name, a setting, a role's tool) is held the same way; each of these is replay-safe
  // (the answer is one event per round, a note carries its key, a stream setting is a set, a press start carries its key and a press end is refused once it has one), so a window that sends it again changes nothing twice.
  const SAVE = new Set(['PUT', 'PATCH', 'DELETE']), POST_SAVE = /^\/api\/(tickets\/[^/]+\/(answer|notes|picks)|lanes\/[^/]+|config|roles\/[^/]+)$|^\/api\/chat-presses(\/[^/]+\/end)?$/;
  const isSave = req => SAVE.has(req.method) || (req.method === 'POST' && POST_SAVE.test(new URL(req.url, 'http://x').pathname));
  const guardSilence = (up, res, req, left = saveMs) => {
    if (req && isSave(req)) {
      const s = setTimeout(() => {
        if (res.headersSent) return;
        cut(up, 'the save was not confirmed in time');
        const body = Buffer.from(JSON.stringify({ error: `the engine did not confirm the save within ${saveMs / 1000} s (it is restarting or busy): the old value is kept, send it again`, saveRefused: true, reason: 'the engine did not answer in time' }));
        res.writeHead(503, { 'content-type': 'application/json', 'content-length': body.length, 'retry-after': '1' });
        res.end(body);
      }, left);
      s.unref?.();
      up.on('response', () => clearTimeout(s));
      up.on('close', () => clearTimeout(s));
      res.on('close', () => clearTimeout(s));
    }
    // A filing reads each new proof of its plan before it answers (src/filing-read.mjs, up to a minute): it gets four times the wait.
    const wait = req?.method === 'POST' && /^\/api\/filing(\?|$)/.test(req.url) ? silentMs * 4 : silentMs;
    const t = setTimeout(() => { if (req?.method === 'POST' && CHECK.test(new URL(req.url, 'http://x').pathname) && !req.checkNoted) { req.checkNoted = true; noteLost(req, req.frontAt ?? Date.now(), 'the front process cut the check request: no answer in time'); } up.destroy(new Error('engine silent')); }, wait);
    t.unref?.();
    up.on('response', () => clearTimeout(t));
    up.on('close', () => clearTimeout(t));
    res.on('close', () => clearTimeout(t));
  };
  // A check request (Check now, src/check-presses.mjs): the front adds the time it got it, tells the engine when it sent the answer, and
  // keeps a record of one it cut or refused, sent to the engine once it answers again.
  const CHECK = /^\/api\/tickets\/([^/]+)\/lines\/(\d+)\/check$/;
  const lost = [];
  const sendToEngine = (method, path, body, auth) => new Promise(ok => {
    const data = Buffer.from(JSON.stringify(body));
    const up = request({ socketPath: socket, path, method, headers: { 'content-type': 'application/json', 'content-length': data.length, authorization: auth ?? `Bearer ${token}` } }, a => { a.resume(); a.on('end', () => ok(a.statusCode < 300)); });
    up.on('error', () => ok(false)); up.setTimeout(3000, () => up.destroy());
    up.end(data);
  });
  const flushLost = async () => { while (lost.length) { const x = lost[0]; if (!(await sendToEngine('POST', '/api/check-presses/lost', x))) return; lost.shift(); } };
  const noteLost = (req, got, why) => {
    const m = CHECK.exec(new URL(req.url, 'http://x').pathname);
    if (!m || req.method !== 'POST' || !token) return;
    if (lost.length < 100) lost.push({ outcome: decodeURIComponent(m[1]), line: Number(m[2]), got, sent: Date.now(), why });
    flushLost();
  };
  const refuseAway = (res, req) => {
    if (req && req.method === 'POST' && CHECK.test(new URL(req.url, 'http://x').pathname) && !req.checkNoted) { req.checkNoted = true; noteLost(req, req.frontAt ?? Date.now(), 'the front process refused the check request: the engine did not answer'); }
    // A save that is refused says so and says why (a window that sees `saveRefused` keeps the old value and sends it again), never a silent wait to its own limit.
    const body = Buffer.from(JSON.stringify({ error: 'engine away', engineAway: true, since: new Date(away || Date.now()).toISOString(), ...(req && isSave(req) && { saveRefused: true, reason: 'the engine is restarting or away: the save was not made, the old value is kept, send it again' }) }));
    res.writeHead(503, { 'content-type': 'application/json', 'content-length': body.length, 'retry-after': '1', ...awayHeaders() });
    res.end(body);
  };
  // One live reading of the held board. A reading with a difference (a healed one too) stops the kept answers of the ticket list at once: it is read
  // from the engine until the next reads are kept again, so a wrong row is never sent twice, and the right ones come back with those reads.
  const reading = m => {
    // Only the ticket list is dropped: the held board of the sample is that list, and the other routes are read from the database, not from the stream.
    if (m.ok === false || m.healed) for (const k of [...kept.keys()]) if (/^\/api\/tickets(\?|$)/.test(k)) { helper?.postMessage({ type: 'drop', key: k }); kept.delete(k); }
    try { onReading(m); } catch (e) { log(`front reading: ${e.message}`); }
  };
  const startHelper = () => {
    if (!db) return;
    helper = new Worker(fileURLToPath(new URL('./front-helper.mjs', import.meta.url)), { workerData: { db, socket, token, everyMs, minGapMs, sampleMs, slowGapMs }, resourceLimits: THREAD_LIMITS });
    helper.on('message', m => { if (m.type === 'reading') { reading(m); } else if (m.type === 'ready') { if (m.key === SEEDS[6]) warmFirstTickets(m.body); const k = kept.get(m.key) ?? (SEEDS.includes(m.key) || seedPages.has(m.key) ? { path: m.key, used: Date.now() } : null); if (k) kept.set(m.key, { ...k, status: m.status, headers: clean(m.headers), body: Buffer.from(m.body.buffer, m.body.byteOffset, m.body.byteLength), change: m.change }); nextPage(m.key); for (const f of [...(waiting.get(m.key) ?? [])]) f(); } });
    helper.on('error', e => log(`front helper: ${e.message}`));
    const me = helper;
    let ended;
    helperGone = new Promise(ok => { ended = ok; });
    // A helper that dies is started again, with the reads it kept: without it each kept list is the engine's work until the next restart.
    helper.on('exit', () => {
      if (helper === me) helper = null;
      ended();
      if (!closing) setTimeout(() => { if (!closing && !helper) { startHelper(); for (const [key, k] of kept) helper.postMessage({ type: 'want', key, path: k.path }); } }, backoff(++helperFails, 100, 60_000)).unref?.();
    });
  };

  const dropReaderDir = () => { if (readerDir) try { rmSync(readerDir, { recursive: true, force: true }); } catch { /* gone already */ } };
  // The first read of a sum on a fresh thread takes ten times as long as the next ones (its code and the board's first reading): read once now.
  const warm = slot => {
    // The sums the front keeps from the start (ALWAYS_WARM) are asked by warmSums, whose answer is kept: asking them here too threw the first answer away and doubled the first pass.
    const i = slots.indexOf(slot), paths = i === 2 ? ['/api/runs?limit=1', '/api/questions?state=open&limit=1'] : [];
    for (const path of paths) { const up = request({ socketPath: slot.socket, path, method: 'GET', headers: { authorization: `Bearer ${token}`, host: '127.0.0.1' } }, a => a.resume()); up.on('error', () => {}); up.end(); }
  };
  // The two list readers (the third and the fourth) are told of each other's build, so they never build at the same time.
  const setBuilding = (slot, on) => { slot.building = on; const i = slots.indexOf(slot); if (i === 2 || i === 3) slots[5 - i]?.worker?.postMessage({ type: 'twin', on }); };
  const startReader = (slot = null) => {
    if (!db || !ticketReader) return;
    if (!slot) { for (const x of slots) startReader(x); return; }
    if (!readerDir) {
      try { readerDir = mkdtempSync(join(tmpdir(), 'offt-')); } catch (e) { log(`front ticket reader: ${e.message}`); return; }
      // The folder of its socket goes with the process, however the front ends (a close, a signal, a test that never closes it).
      process.once('exit', dropReaderDir);
    }
    // A new socket for each start: the one of a thread that was killed is left behind, and a listen on it would fail.
    slot.socket = join(readerDir, `s${++readerStarts}`);
    let plain = {};
    try { plain = JSON.parse(JSON.stringify(api)); } catch { /* an option the thread cannot take is left out: the engine's own answer stays the fallback */ }
    const me = slot.worker = new Worker(fileURLToPath(new URL('./front-ticket.mjs', import.meta.url)), { workerData: { db, token, socket: slot.socket, api: plain, warmOffset: slots.indexOf(slot) === 3 ? LIST_EVERY_MS / 2 : 0 }, resourceLimits: THREAD_LIMITS });
    me.on('message', m => { if (m.type === 'building') setBuilding(slot, m.on); else if (m.type === 'up') { slot.up = true; slot.wasUp = true; slot.fails = 0; warm(slot); warmSums(); } else if (m.type === 'failed') { slot.up = false; log(`front ticket reader: ${m.error}`); me.terminate().catch(() => {}); } }); // a thread that failed to start is ended, and the exit below starts a new one: reads never stay on the engine for good
    me.on('error', e => { slot.up = false; log(`front ticket reader: ${e.message}`); });
    // A thread that ends by a fault (a kill, a crash) is started again after a moment; until it is up, the kept answer or the engine reads.
    me.on('exit', () => {
      if (slot.worker === me) { slot.up = false; setBuilding(slot, false); slot.worker = null; }
      if (!closing) setTimeout(() => { if (!closing && !slot.worker) startReader(slot); }, backoff(++slot.fails, 100, 5000)).unref?.();
    });
  };

  // A read that falls back to the engine is logged once for each route and cause, so a reader that is off or failing shows, and a log does not fill.
  const told = new Set();
  const slowTold = new Map();
  const slowLogged = (what, by, why, ms) => { const k = `${what}|${by}|${why}`, now = Date.now(); if (now - (slowTold.get(k) ?? 0) < 10_000) return; slowTold.set(k, now); if (slowTold.size > 200) slowTold.clear(); log(`front slow read: route ${what}, answered by ${by}, waited on ${why}, ${ms} ms`); };
  const fellBack = (route, why) => { const k = `${route.replace(/^\/api\/tickets\/[^/]+$/, '/api/tickets/:id')}|${why}`; if (told.has(k)) return; told.add(k); log(`front read fell back to the engine: route ${k.replace('|', ', cause: ')}`); };
  const keepSum = (key, body, headers, at) => {
    const change = Number(headers['x-change'] ?? 0);
    const m = HELD_TICKET.test(key.split('?')[0]) ? heldTickets : HELD_LIST.test(key) ? heldLists : sumKept, max = m === sumKept ? MAX_SUMS : m === heldLists ? MAX_HELD_LISTS : MAX_HELD_TICKETS;
    if (m.get(key)?.at > at) return;
    if (CONFIG_READ.test(key) && at <= configSavedAt) return; // asked before the newest save of the settings: it may not hold it
    if (CONFIG_READ.test(key)) savedConfig = null;
    m.delete(key); // the newest stored is last, so the oldest goes first
    m.set(key, { at, change, headers: clean(headers), body });
    for (const k of m.keys()) { if (m.size <= max) break; if (k !== key) m.delete(k); }
  };
  // A first read of a page of the questions or the runs that the front holds no copy of (another page size) is cut from a held copy of the same list with a
  // larger page: the rows are in one order, so the first `limit` rows of a longer page are that page. It waited for a reader thread behind a board pass (1.5 s in the test).
  const PAGED = { '/api/questions': 100, '/api/runs': 200 };
  const prefixCopy = key => {
    let u; try { u = new URL(key, 'http://x'); } catch { return null; }
    const fallback = PAGED[u.pathname];
    if (!fallback || [...u.searchParams.keys()].some(k => k !== 'limit' && !(k === 'state' && u.pathname === '/api/questions'))) return null;
    const limit = u.searchParams.has('limit') ? Number(u.searchParams.get('limit')) : fallback, state = u.searchParams.get('state');
    if (!Number.isInteger(limit) || limit < 1) return null;
    let best = null;
    for (const [k, e] of sumKept) {
      let v; try { v = new URL(k, 'http://x'); } catch { continue; }
      if (k === key || v.pathname !== u.pathname || v.searchParams.get('state') !== state || e.status !== undefined && e.status !== 200 || [...v.searchParams.keys()].some(x => x !== 'limit' && x !== 'state')) continue;
      const had = v.searchParams.has('limit') ? Number(v.searchParams.get('limit')) : fallback;
      if (!Number.isInteger(had) || had < 1 || RUNNING_PREVIEW.test(e.body.toString()) || (best && best.e.at >= e.at)) continue;
      best = { e, had };
    }
    if (!best) return null;
    let rows; try { rows = JSON.parse(best.e.body.toString()); } catch { return null; }
    if (!Array.isArray(rows) || (limit > best.had && rows.length >= best.had)) return null; // a longer page than the held one, with more rows behind it, is not in it
    const body = Buffer.from(JSON.stringify(rows.slice(0, limit)));
    return { at: best.e.at, change: best.e.change, headers: { ...best.e.headers }, body };
  };
  // A newer copy of a kept sum, asked of the reader with no read waiting for it.
  const refreshSum = (key, path) => {
    const slot = slotFor(path);
    if (!slot || sumAsking.has(key)) return;
    sumAsking.add(key);
    const at = Date.now();
    if (!unanswered.has(key)) unanswered.set(key, at);
    const up = request({ socketPath: slot.socket, path: key, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${token}`, 'x-saved': String(saved), 'accept-encoding': 'identity' }, agent: readerAgent, timeout: readMs }, a => {
      const parts = [];
      a.on('data', c => parts.push(c));
      a.on('error', () => sumAsking.delete(key));
      a.on('end', () => { sumAsking.delete(key); if (a.statusCode === 200) { unanswered.delete(key); keepSum(key, Buffer.concat(parts), a.headers, at); } });
    });
    up.on('timeout', () => up.destroy()); up.on('error', () => sumAsking.delete(key)); up.end();
  };
  // The sums of the window are asked of the reader every SUM_FRESH_MS whether or not a window reads them: a window that wakes after a quiet
  // time finds its sums in memory, and never waits for the reader to work all of them out at once (420 to 726 ms at 4 or more jobs).
  const sumRead = new Map(); // address -> when a window last read it
  const unanswered = new Map(); // address -> when the reader was first asked for a newer copy and has not answered since
  const fenceOf = path => { const id = /^\/api\/tickets\/([^/?]+)/.exec(path)?.[1]; return (id && savedBy.get(decodeURIComponent(id))) || 0; };
  const noteSave = (path, change) => {
    const id = /^\/api\/(?:tickets|outcomes)\/([^/?]+)/.exec(path)?.[1];
    if (id && change) { const k = decodeURIComponent(id); savedBy.delete(k); savedBy.set(k, change); for (const old of savedBy.keys()) { if (savedBy.size <= MAX_FENCES) break; savedBy.delete(old); } }
  };
  const warmSums = () => { if (closing || !slots.some(x => x.up)) return; const now = Date.now(); for (const [key, t] of sumRead) { const idle = now - t > SUM_WARM_MS; if (idle && !ALWAYS_WARM.includes(key)) { sumRead.delete(key); continue; } const e = sumKept.get(key); if (idle) { if (!e || now - e.at > (key === '/api/config' ? CONFIG_IDLE_MS : SUM_IDLE_MS)) refreshSum(key, key.split('?')[0]); continue; } if (TIMED_SUM.test(key) ? (!e || now - e.at > METER_WARM_MS) : (!e || now - e.at > SUM_FRESH_MS || e.change < saved)) refreshSum(key, key.split('?')[0]); } };
  // The tickets (and whys) the window read in the last TICKET_WARM_MS are asked again of the reader once their copy is SUM_FRESH_MS old, a few at a
  // time, so the next read of one finds a copy in memory and never waits for the reader, which a board pass can hold for seconds at 4 or more jobs.
  const ticketRead = new Map();
  const warmTickets = () => {
    if (closing || !slots.some(x => x.up)) return;
    const now = Date.now(); let asked = 0;
    for (const key of firstTickets) if (ticketRead.has(key) || ticketRead.size < MAX_HELD_TICKETS) ticketRead.set(key, now - TICKET_RECENT_MS - 1); // kept warm for as long as the front runs
    for (const [key, t] of ticketRead) {
      if (now - t > TICKET_WARM_MS) { ticketRead.delete(key); continue; }
      const e = heldTickets.get(key);
      if (asked < WARM_TICKETS_PER_TICK && (!e || now - e.at > (now - t > TICKET_RECENT_MS ? TICKET_IDLE_MS : SUM_FRESH_MS))) { if (!sumAsking.has(key)) asked++; refreshSum(key, key.split('?')[0]); }
    }
  };
  // The tickets of the first page of the list (the newest changed) are read of the reader from the start and kept warm, so the window's first read of one
  // is a copy in memory, never a wait for a reader thread that a board pass holds (3.6 s live at 4 or more jobs, 2026-12-31).
  let firstTickets = [];
  const warmFirstTickets = body => {
    let rows; try { rows = JSON.parse(Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString()); } catch { return; }
    if (!Array.isArray(rows)) return;
    firstTickets = rows.filter(r => typeof r?.id === 'string').slice(0, FIRST_TICKETS).map(r => `/api/tickets/${encodeURIComponent(r.id)}`);
  };
  const warmTimer = setInterval(() => { warmSums(); warmTickets(); }, SUM_FRESH_MS);
  warmTimer.unref();
  // A read of one ticket from the reader thread: the whole answer within readMs, and a 200 with no preview in it (a preview moves with
  // no change in the database, so its ticket is the engine's). Anything else calls `otherwise`, the kept answer or the engine.
  let listPinged = 0;
  // The reader that answers this route is busy with a read or builds the board: a copy the front holds is sent, and a newer one is asked of the reader.
  const readerHeld = route => { const x = slotFor(route); return !!x && (x.busy > 0 || !!x.building); };
  // A held page of the list, when it may be sent: not behind a save the window made, unless it is young.
  const heldList = url => { const e = heldLists.get(url); if (!e) return null; const age = Date.now() - e.at; return e.change >= ownSaved || age <= LIST_BEHIND_MS ? { e, age } : null; };
  const sendHeld = (res, e) => { res.writeHead(200, { ...e.headers, 'content-length': e.body.length, 'x-answered-by': 'front', 'x-read-by': 'reader', 'x-sum-stale': '1', ...awayHeaders() }); res.end(e.body); };
  const viaReader = (req, res, otherwise, by = null, ticket = false, store = null) => {
    const askedAt = Date.now();
    const route = new URL(req.url, 'http://x').pathname;
    let slot = slotFor(route);
    if (!slot) { fellBack(route, 'no reader thread is up'); return otherwise(); }
    // A reader thread works one read at a time. A ticket read that would queue behind a read still in flight goes to an idle thread instead.
    // A thread that works out the memo of the board on its clock (building) answers nothing until it is done: a ticket read goes to a thread that is neither busy nor building.
    if (HELD_TICKET.test(route) && (slot.busy > 0 || slot.building)) slot = slots.find(x => x.up && !x.busy && !x.building) ?? slots.find(x => x.up && !x.busy) ?? slot;
    // A page of the list: the list reader that is not building the list answers it (the second reader holds the list too, its builds half a turn later).
    if (route === '/api/tickets') {
      const twin = slots[slot === slots[2] ? 3 : 2];
      if (slot.building && twin?.up && !twin.building) slot = twin;
      if (slots[3]?.up && Date.now() - listPinged > LIST_PING_MS) { listPinged = Date.now(); const ping = request({ socketPath: slots[3].socket, path: '/api/tickets?limit=1&offset=0', method: 'GET', headers: { authorization: `Bearer ${token}`, host: '127.0.0.1' }, agent: readerAgent }, a => a.resume()); ping.on('error', () => {}); ping.end(); } // the second reader learns that the list is read, and builds it on its clock too
    }
    if (req.readTrace) Object.assign(req.readTrace, { busy: slot.busy > 0, building: !!slot.building });
    slot.busy = (slot.busy ?? 0) + 1;
    let over = false, why = 'the reader gave no whole answer in time';
    let freed = false; const free = () => { if (!freed) { freed = true; slot.busy--; } };
    // A list read that one reader thread fails (an answer that is no 200, a call that broke: a thread that ends or restarts) is asked once of the other list reader
    // before the engine: the engine's busy thread took 1.7 to 3.5 s for these at 4 or more jobs (live, 2027-01-02).
    let retried = false;
    const retry = () => {
      if (retried || over || route !== '/api/tickets' || !/^the reader (answered|call failed)/.test(why)) return false;
      const next = slots.find(x => x.up && x !== slot && !x.building) ?? slots.find(x => x.up && x !== slot);
      if (!next) return false;
      retried = true; free(); clearTimeout(cap); cap = setTimeout(give, RETRY_MS); cap.unref?.(); ask(false, next, true); return true;
    };
    const give = () => { if (retry()) return; free(); if (over) return; over = true; clearTimeout(cap); clearTimeout(hedgeTimer); for (const h of hedges) h.destroy(); if (!res.destroyed && !res.headersSent) { const plain = !req.headers.origin && LOOPBACK_HOST.test(req.headers.host ?? '') && !Object.keys(req.headers).some(k => PROXY_HEADER.test(k)), h = !plain ? null : ticket ? heldTickets.get(req.url) : route === '/api/tickets' ? heldList(req.url)?.e : null; if (h && (!ticket || (h.change >= fenceOf(route) && !RUNNING_PREVIEW.test(h.body.toString())))) { refreshSum(req.url, route); return void sendHeld(res, h); } if (req.readTrace) req.readTrace.fell = true; fellBack(route, why); otherwise(); } };
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k) && k !== 'x-saved'));
    headers['x-saved'] = String(ticket ? fenceOf(route) : saved); // the newest save this front passed on (of this ticket, for a ticket): the reader never sends a kept sum older than it
    if (ticket) headers['x-held-ok'] = String(TICKET_HOLD_MS);
    else if (route === '/api/tickets') headers['x-held-ok'] = String(LIST_HOLD_MS); // a page of the list may be cut from the reader's list as it is up to this old, never one behind that save // the reader may take the board memo it holds as it is up to this old, never one behind that save
    // A kept socket that the reader closed while it idled resets at its first use: the read is asked once more on a new socket, and only a second fault sends it to the engine.
    const hedges = [];
    const ask = (again, on = slot, hedge = false) => { const call = request({ socketPath: on.socket, path: req.url, method: 'GET', headers, agent: readerAgent }, answer => {
      const parts = [];
      answer.on('data', c => parts.push(c));
      answer.on('error', hedge ? () => {} : give);
      answer.on('end', () => {
        if (over) return;
        const body = Buffer.concat(parts);
        // Only a ticket read with a running preview in it goes to the engine; the word alone (a question that asked for a preview, a step
        // named so, in a list) is no reason: every list and most tickets were passed on for it, behind the engine's board work.
        // A 400 or 404 the reader gives (a read with no ticket named, a run or stream that is not there) is the answer the engine would give from the same database: it is sent as the reader's, never asked of the engine again (the engine's busy thread took 170 to 2,300 ms for it).
        if ((answer.statusCode === 400 || answer.statusCode === 404 || (answer.statusCode === 501 && CI_READ.test(route))) && !ticket && !hedge && route !== '/api/tickets' && !HELD_TICKET.test(route)) {
          free(); over = true; clearTimeout(cap); clearTimeout(hedgeTimer); for (const h of hedges) if (h !== call) h.destroy();
          if (req.readTrace) req.readTrace.answerMs = Date.now() - askedAt;
          res.writeHead(answer.statusCode, { ...clean(answer.headers), 'content-length': body.length, 'x-answered-by': 'front', ...(by && { 'x-read-by': by }), ...awayHeaders() });
          return void res.end(body);
        }
        if (answer.statusCode !== 200) { if (hedge) return; why = `the reader answered ${answer.statusCode}`; return give(); }
        if ((!by || ticket) && RUNNING_PREVIEW.test(body.toString())) { if (hedge) return; why = 'the ticket holds a running preview, which only the engine knows'; return give(); }
        free(); over = true; clearTimeout(cap); clearTimeout(hedgeTimer); for (const h of hedges) if (h !== call) h.destroy();
        if (req.readTrace) req.readTrace.answerMs = Date.now() - askedAt; // the time the reader thread took, from the ask to its whole answer
        store?.(body, answer.headers, askedAt);
        res.writeHead(200, { ...clean(answer.headers), 'content-length': body.length, 'x-answered-by': 'front', ...(by && { 'x-read-by': by }), ...awayHeaders() });
        res.end(body);
      });
    });
    call.on('error', e => {
      if (hedge) return;
      if (again && !over && e.code === 'ECONNRESET' && call.reusedSocket) return ask(false);
      why = `the reader call failed: ${e.message}`; give();
    });
    hedges.push(call);
    call.end(); };
    let cap = setTimeout(give, readMs); cap.unref?.();
    // A list reader that starts to build the list just after the read was sent answers nothing until it is done (150 to 330 ms at 6,400 tickets): the other list reader is asked too, and the first whole answer is sent.
    const twin = route === '/api/tickets' ? slots[slot === slots[2] ? 3 : 2] : null;
    const hedgeTimer = twin && twin !== slot ? setTimeout(() => { if (!over && twin.up) ask(false, twin, true); }, LIST_HEDGE_MS) : null;
    hedgeTimer?.unref?.();
    res.on('close', () => { free(); over = true; clearTimeout(cap); clearTimeout(hedgeTimer); for (const h of hedges) h.destroy(); });
    ask(true);
  };

  // A layout save (PUT or DELETE of one card, frame or note) is confirmed by a reader thread of this process, on its own connection, and never by the
  // engine's one thread: that thread is held for 1 s or more by a board pass at 4 or more jobs, and the save waited behind it (1004 ms failed, 1002 ms and
  // 1327 ms live at 7 jobs, 2027-01-01). The reader keeps the frame rules and the wait for a held write lock (src/layout.mjs). The engine is told after the answer,
  // so it sends the `layout` event on its stream; a reader that is down, silent or failing leaves the save to the engine as before.
  const LAYOUT_SAVE = /^\/api\/streams\/([^/]+)\/layout\/[^/]+\/[^/]+$/, SAVE_STEP_MS = 200, SAVE_LAST_MS = 700;
  // A ticket-answer save is confirmed the same way (7,336 ms live at 7 jobs, 2027-01-01: it waited behind a pass on the engine's thread). The answer is one event
  // written by the reader's connection; the controller reads it from the database, so the engine needs no word after it.
  const ANSWER_SAVE = /^\/api\/tickets\/[^/]+\/answer$/;
  // A lane save (POST /api/lanes/:id: a stream's mode, slots or name) is confirmed the same way (1,003 ms, 5,007 ms and 8,379 ms live at 18 jobs, 2027-01-02). It writes one field of the
  // settings file, a set, so a second try changes nothing twice; the engine's own config reload brings it to the scheduler. The order of the lanes (PUT /api/lanes/order) stays the engine's.
  const LANE_SAVE = /^\/api\/lanes\/(?!order$)[^/]+$/;
  // A settings save (POST /api/config: the pause, the limits, the runner) is confirmed the same way (1,011 ms in the live-size load, 2027-01-02). The reader writes the file and the
  // pause; the engine is told after the answer, takes the pause at once from the file and sends its events. A reader that fails leaves the save to the engine as before.
  const CONFIG_SAVE = /^\/api\/config$/;
  const layoutSave = (req, res, p) => {
    const layout = LAYOUT_SAVE.exec(p), began = Date.now();
    const parts = [];
    req.on('data', c => parts.push(c));
    req.on('end', () => {
      const data = Buffer.concat(parts), order = [slots[3], ...slots].filter((x, i, all) => x?.up && all.indexOf(x) === i).sort((x, y) => (x.busy > 0 || x.building ? 1 : 0) - (y.busy > 0 || y.building ? 1 : 0));
      const headers = { ...Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k) && k !== 'content-length')), 'content-length': data.length };
      let over = false;
      const viaEngine = () => {
        if (over) return; over = true; req.saveWhy ??= 'reader-fell-back';
        if (down()) return refuseAway(res, req);
        const up = request({ socketPath: socket, path: req.url, method: req.method, headers }, a => { away = 0; res.writeHead(a.statusCode, clean(a.headers)); a.pipe(res); });
        guardSilence(up, res, req, Math.max(100, saveMs - (Date.now() - began))); // the whole save is refused at saveMs, the wait for the readers counted
        up.on('error', e => { failed(e); if (!res.headersSent) refuse(res, 502, 'engine away'); });
        up.end(data);
      };
      // The readers are asked one after another with no wait added (src/hedged-save.mjs): the next starts after SAVE_STEP_MS or at once when one fails, every try stays open,
      // the first answer wins, and the engine is asked after SAVE_LAST_MS, so a save never waits for the readers one at a time (six busy ones held it 2.1 s).
      // The write is a set or one event per round, so a second try changes nothing twice.
      const tries = order.map(slot => (win, lose) => {
        const call = request({ socketPath: slot.socket, path: req.url, method: req.method, headers, agent: readerAgent }, a => {
          const out = [];
          a.on('data', c => out.push(c));
          a.on('error', lose);
          a.on('end', () => {
            if (a.statusCode >= 500) return lose();
            if (over || !win()) return;
            over = true;
            const body = Buffer.concat(out);
            res.writeHead(a.statusCode, { ...clean(a.headers), 'content-length': body.length, 'x-answered-by': 'front', 'x-saved-by': 'reader', ...awayHeaders() });
            res.end(body);
            if (a.statusCode === 200 && layout && !down()) sendToEngine('POST', `/api/streams/${layout[1]}/layout-saved`, {});
            if (a.statusCode === 200 && CONFIG_SAVE.test(new URL(req.url, 'http://x').pathname)) { configSavedAt = Date.now(); const before = sumKept.get('/api/config'); for (const k of [...sumKept.keys()]) if (CONFIG_READ.test(k)) sumKept.delete(k); savedConfig = null; if (before) keepSavedConfig(body.toString(), before, configSavedAt); if (!down()) sendToEngine('POST', '/api/config-saved', {}); }
          });
        });
        call.on('error', lose);
        call.end(data);
        return () => call.destroy();
      });
      const stopTries = hedgedSave(tries, { stepMs: SAVE_STEP_MS, lastMs: SAVE_LAST_MS, giveUp: viaEngine });
      res.on('close', () => { if (!over) { over = true; stopTries(); } });
    });
  };

  const refuse = (res, status, message) => {
    const body = Buffer.from(JSON.stringify({ error: message }));
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': body.length });
    res.end(body);
  };

  // Pass the request on to the engine, headers and body as they came, the answer back as it comes (a stream too).
  // A save of the settings drops the copy of the settings read, so the next read waited for a reader thread, behind a board pass (1.5 s here). The save's own answer holds
  // the new settings: laid over the copy before it, it is sent while a reader is held (the pauses and runner changes in it are the reader's, and come with its next answer).
  let savedConfig = null; // the copy made from the save's answer: sent only while every reader is held, else the reader answers (its pauses are the newest)
  const keepSavedConfig = (text, before, at) => {
    if (sumKept.has('/api/config')) return;
    try {
      const saved = JSON.parse(text), old = JSON.parse(before.body.toString());
      if (!saved || typeof saved !== 'object' || Array.isArray(saved) || !old || typeof old !== 'object') return;
      const body = Buffer.from(JSON.stringify({ ...old, ...saved, pauses: old.pauses, runnerChanges: old.runnerChanges }));
      savedConfig = { at, headers: { ...before.headers, 'content-length': String(body.length) }, body };
    } catch { /* the reader's answer is the copy */ }
  };
  const settingsAfterSave = (a, before) => {
    const parts = [], at = Date.now();
    a.on('data', c => parts.push(c));
    a.on('end', () => keepSavedConfig(Buffer.concat(parts).toString(), before, at));
  };

  const pass = (req, res, { onAnswer } = {}) => {
    // A window read the engine answers with no other cause set says what kept the reader out of it, so a slow row never says only "engine".
    if (req.method === 'GET' && req.readTrace && !req.readTrace.off && !req.readTrace.down && !req.readTrace.notOwner && !req.readTrace.never && !req.readTrace.fell) {
      const p = new URL(req.url, 'http://x').pathname;
      if (!(READER_LISTS.test(p) || SUM_ROUTES.test(req.url) || HELD_TICKET.test(p) || p === '/api/tickets')) req.readTrace.unrouted = true;
      else if (ticketReader && !slots.some(x => x.up)) req.readTrace.noThread = true;
    }
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k) && k !== 'x-front-at'));
    const check = req.method === 'POST' && CHECK.test(new URL(req.url, 'http://x').pathname);
    if (check) { req.frontAt = Date.now(); headers['x-front-at'] = String(req.frontAt); }
    // The copy this read may be answered with when the engine is slow or away (set by the route for a plain read of the owner).
    const sendStale = () => {
      const e = req.heldCopy?.();
      if (!e || res.headersSent || res.destroyed) return false;
      res.writeHead(200, { ...e.headers, 'content-length': e.body.length, 'x-answered-by': 'front', 'x-read-by': 'reader', 'x-sum-stale': '1', ...awayHeaders() });
      res.end(e.body);
      return true;
    };
    const up = request({ socketPath: socket, path: req.url, method: req.method, headers }, answer => {
      away = 0;
      const out = Object.fromEntries(Object.entries(answer.headers).filter(([k]) => !HOP.has(k)));
      if (req.method === 'GET' && req.url.startsWith('/api/') && !out['x-read-by']) out['x-read-by'] = 'engine'; // every read names the process that answered it
      res.writeHead(answer.statusCode, out);
      onAnswer?.(answer);
      const press = answer.headers['x-press'];
      if (check && press) res.on('finish', () => { sendToEngine('PUT', `/api/check-presses/${encodeURIComponent(press)}/sent`, { at: Date.now() }); });
      answer.pipe(res);
      answer.on('error', () => res.destroy());
    });
    guardSilence(up, res, req);
    up.on('error', e => { failed(e); if (sendStale()) return; if (!res.headersSent && !res.destroyed) refuseAway(res, req); else if (!e.cut) res.destroy(); });
    res.on('close', () => cut(up, 'the asker left'));
    if (req.heldCopy) { const t = setTimeout(() => { if (!res.headersSent && req.heldCopy() && sendStale()) cut(up, 'a held copy was sent while the engine was busy'); }, HELD_ENGINE_MS); t.unref?.(); up.on('response', () => clearTimeout(t)); up.on('close', () => clearTimeout(t)); res.on('close', () => clearTimeout(t)); }
    req.pipe(up);
  };

  // The whole short list (`closed=short&all=1`) is not kept from the start (its copy is large), so its first read waited for the reader to build the whole board
  // (179 ms at 6,400 tickets, 3 s at 10,900). Its rows are the rows of the short pages the front keeps from the start, in order: when those pages are all ready, from one
  // change, and hold every row the first page counts, the whole list is their bytes joined, never a build.
  const WHOLE_SHORT = '/api/tickets?closed=short&all=1', PAGE_1000 = o => `/api/tickets?closed=short&limit=1000&offset=${o}`;
  const wholeFromPages = () => {
    const first = kept.get(PAGE_1000(0)), total = Number(first?.headers['x-total-count']);
    if (!first?.body || !first.change || !Number.isInteger(total) || total <= 0) return null;
    const parts = [Buffer.from('[')];
    for (let o = 0; o < total; o += 1000) {
      const k = kept.get(PAGE_1000(o));
      if (!k?.body || k.change !== first.change || k.status !== 200 || k.body.length < 3 || k.body[0] !== 0x5b || k.body[k.body.length - 1] !== 0x5d) return null;
      if (o) parts.push(Buffer.from(','));
      parts.push(k.body.subarray(1, k.body.length - 1));
    }
    parts.push(Buffer.from(']'));
    const body = Buffer.concat(parts);
    return { status: 200, headers: first.headers, body, change: first.change };
  };
  // A read answered whole is also the next ready answer of its key, and the helper keeps it from then on.
  const keepRead = (key, path, headers, body) => {
    // The forms kept from the start (the seeds and the later pages) never make room: 13 pages of 500 and 7 short pages filled MAX_KEPT, and a form read once went in at the cost of a page the window reads again.
    const group = [...kept].filter(([k, v]) => !SEEDS.includes(k) && !seedPages.has(k) && KEPT_TICKET.test(v.path.split('?')[0]) === KEPT_TICKET.test(path.split('?')[0]));
    if (group.length >= (KEPT_TICKET.test(path.split('?')[0]) ? MAX_TICKETS : MAX_KEPT) && !kept.has(key)) { const old = group.sort((a, b) => a[1].used - b[1].used)[0][0]; kept.delete(old); helper?.postMessage({ type: 'drop', key: old }); }
    kept.set(key, { path, status: 200, headers: clean(headers), body, change: Number(headers['x-change']) || 0, used: Date.now() });
    helper?.postMessage({ type: 'want', key, path });
  };

  const remember = (req, res, key, path) => {
    // Passed on and kept: the answer comes whole to the front, and is also the next ready answer of this key.
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k)));
    const up = request({ socketPath: socket, path: req.url, method: 'GET', headers }, answer => {
      away = 0;
      const parts = [];
      answer.on('data', c => parts.push(c));
      answer.on('error', () => {});
      answer.on('end', () => {
        const body = Buffer.concat(parts), out = Object.fromEntries(Object.entries(answer.headers).filter(([k]) => !HOP.has(k)));
        res.writeHead(answer.statusCode, { ...out, 'x-read-by': 'engine' }); res.end(body);
        if (answer.statusCode === 200) keepRead(key, path, out, body);
      });
    });
    guardSilence(up, res);
    up.on('error', e => { failed(e); if (!res.headersSent) refuseAway(res, req); });
    res.on('close', () => cut(up, 'the asker left'));
    up.end();
  };

  const file = async (req, res, p) => {
    if (!web) return refuse(res, 404, 'no web');
    if (p === '/' || !root) root = await realpath(web);
    const inside = f => { const rel = relative(root, f); return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); };
    let f;
    try { f = await realpath(join(root, p === '/' ? 'index.html' : p)); } catch { return refuse(res, 404, 'no such file'); }
    if (!inside(f)) return refuse(res, 403, 'path outside the web folder');
    if (!(await stat(f)).isFile()) return refuse(res, 404, 'no such file');
    const data = await readFile(f);
    res.writeHead(200, { 'content-type': typeOfPage(f), 'cache-control': 'no-cache' });
    res.end(data);
  };

  // Every reader thread is down for a moment (one that ended by a fault starts again within 100 ms to 5 s): a window read waits up to READER_WAIT_MS for the first to be up, so it is never answered by the engine for that moment.
  const READER_WAIT_MS = 1500;
  const waitForReader = () => new Promise(ok => { const t0 = Date.now(), tick = () => { if (closing || slots.some(x => x.up) || Date.now() - t0 >= READER_WAIT_MS) return ok(); setTimeout(tick, 25).unref?.(); }; tick(); });
  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://x'), p = url.pathname, host = req.headers.host ?? '';
      if (req.method === 'GET' && ticketReader && slots.some(x => x.wasUp) && !slots.some(x => x.up) && !req.waitedForReader && (HELD_TICKET.test(p) || READER_LISTS.test(p) || SUM_ROUTES.test(req.url) || p === '/api/tickets')) {
        req.waitedForReader = true; req.waitStart = Date.now(); req.readTrace = { down: true };
        return void waitForReader().then(() => { if (!slots.some(x => x.up)) fellBack(p, 'no reader thread is up'); server.emit('request', req, res); });
      }
      if (req.method === 'GET' && p.startsWith('/api/') && p !== '/api/stream' && p !== '/api/window-times' && !req.beganAt) {
        req.beganAt = Date.now();
        const began = req.waitStart ?? Date.now();
        req.readTrace = { ...req.readTrace };
        const writeHead = res.writeHead; res.writeHead = function (code, ...a) { const h = a.find(x => x && typeof x === 'object' && !Array.isArray(x)); if (h?.['x-read-by']) req.readTrace.by = h['x-read-by']; return writeHead.call(this, code, ...a); }; // the process a read names is in the headers it is written with
        res.on('close', () => {
          const gaveUp = !res.writableFinished, failedRead = res.statusCode >= 500;
          const by = res.getHeader('x-read-by') ?? req.readTrace.by;
          // A read answered in more than SLOW_READ_MS says what it waited on (a slow row), so the cause of each is read, not guessed.
          if (!gaveUp && !failedRead) {
            const ms = Date.now() - began, t = req.readTrace, split = t.answerMs === undefined ? {} : { answer: Math.min(ms, t.answerMs), front: Math.max(0, ms - t.answerMs) }; // the split: ms in the reader's answer, ms before and after it in the front
            if (ms > SLOW_READ_MS) {
              const why = t.off ? 'reader-off' : t.down ? 'reader-down' : t.notOwner ? 'not-owner' : t.never ? 'reader-never-up' : t.fell ? 'reader-fell-back' : t.noThread ? 'reader-no-thread' : t.unrouted ? 'not-routed' : t.building ? 'reader-building' : t.busy ? 'reader-busy' : by === 'engine' ? 'engine' : 'other';
              if (lostReads.length < MAX_REPORT) lostReads.push({ at: Date.now(), kind: 'slow', ms, ok: true, what: readName(p), ...(['reader', 'kept', 'engine'].includes(by) && { by }), why, ...split });
              slowLogged(readName(p), by ?? 'unknown', why, ms); // the log names the route, the process that answered and the cause, once each 10 s
            } else if (['reader', 'kept', 'engine'].includes(by) && REPORTED_ROUTES.test(p) && lostReads.length < MAX_REPORT) lostReads.push({ at: Date.now(), kind: 'read', ms, ok: true, what: readName(p), by }); // a fast read the engine answered is told too: the engine counts each by route and raises an alarm (src/window-times.mjs)
            return;
          }
          if (lostReads.length < MAX_REPORT) { const t = req.readTrace; lostReads.push({ at: Date.now(), kind: 'read', ms: Date.now() - began, ok: false, what: readName(p), by: ['reader', 'kept', 'engine'].includes(by) ? by : (t.fell || t.off || t.down || t.noThread || t.unrouted || t.never || t.notOwner) ? 'engine' : 'reader' }); } // a failed read names a process too: the one it was asked of
        });
      }
      if ((req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') && p.startsWith('/api/') && p !== '/api/window-times' && !req.savedAt) {
        // A save that takes more than SLOW_SAVE_MS says what it waited on (a slow row): the reader was tried and failed, or the engine's own thread answered it.
        req.savedAt = Date.now();
        res.on('close', () => {
          const ms = Date.now() - req.savedAt;
          if (ms > SLOW_SAVE_MS && lostReads.length < MAX_REPORT) {
            const why = req.saveWhy ?? (res.getHeader('x-saved-by') === 'reader' ? 'reader-busy' : 'engine');
            lostReads.push({ at: Date.now(), kind: 'slow', ms, ok: res.writableFinished && res.statusCode < 500, what: `${req.method} ${p.replace(/^\/api\//, '').split('/').map(x => (/[\d%A-Z]/.test(x) ? '{id}' : x)).join('/')}`.slice(0, 84), why });
          }
        });
      }
      const proxied = Object.keys(req.headers).some(k => PROXY_HEADER.test(k)) || !LOOPBACK_HOST.test(host);
      if (!p.startsWith('/api/') && !p.startsWith('/hooks/')) {
        // A page file is the front's own, for a request from this machine; a request through a proxy or for another Host (a page's own
        // origin included) goes to the engine, which serves it as it does today.
        if (!proxied && req.method === 'GET') return void file(req, res, p).catch(e => { log('front file', e); if (!res.headersSent) refuse(res, 500, 'internal error'); });
        return pass(req, res);
      }
      if (p.startsWith('/api/') && req.method !== 'OPTIONS') {
        const sent = String(req.headers.authorization ?? (p === '/api/stream' && url.searchParams.has('token') ? `Bearer ${url.searchParams.get('token')}` : ''));
        // No token at all is refused here. A token the front cannot judge (a job's own) goes on, and the engine judges it.
        if (token && !sent && !(req.method === 'GET' && OPEN.test(p))) return refuse(res, 401, 'token missing or wrong');
        // The app reads with the file token of engine.json and writes with the owner's: both open every read (src/api.mjs), so both are read here.
        // Only the owner's was, so each read of the app's window went to the engine's thread and the reader threads stood idle.
        const owner = !!token && (same(sent, `Bearer ${token}`) || same(sent, `Bearer ${fileToken(token)}`));
        // The reader is switched off (a difference from a full read turned it off, or the owner did): the engine answers every read in full until
        // it is on again. While the engine is away the kept answers still keep the window's page.
        // A window read route the engine answers with no try of the reader says why: a token the front does not take for the owner's, or no reader thread that ever came up.
        if (req.method === 'GET' && req.readTrace && (READER_LISTS.test(p) || SUM_ROUTES.test(req.url) || HELD_TICKET.test(p) || p === '/api/tickets')) { if (!owner) req.readTrace.notOwner = true; else if (ticketReader && !slots.some(x => x.up || x.wasUp)) req.readTrace.never = true; }
        if (req.method === 'GET' && owner && !readerOn() && !down()) { if (req.readTrace) req.readTrace.off = true; return pass(req, res); }
        const one = KEPT_TICKET.test(p);
        if (req.method === 'GET' && owner && !req.headers.origin && LOOPBACK_HOST.test(host) && !Object.keys(req.headers).some(k => PROXY_HEADER.test(k))) {
          req.heldCopy = () => { const e = HELD_TICKET.test(p) ? heldTickets.get(req.url) : sumKept.get(req.url) ?? heldLists.get(req.url) ?? kept.get(req.url); return e?.body && !RUNNING_PREVIEW.test(e.body.toString()) ? e : null; };
        }
        // A request through a proxy (the window on another machine reaches the engine so) goes to the reader thread as well: the thread's own API
        // holds the proxy's login, host and origin rules and judges it as the engine does. Only a kept answer, made for no proxy, never serves one.
        const later = proxied ? () => pass(req, res) : null;
        // A kept ticket answer that is not older than the last save is sent as it is; any other read of a ticket goes to the reader thread.
        if (req.method === 'GET' && owner && HELD_TICKET.test(p) && !proxied && !req.headers.origin && slots.some(x => x.up)) {
          if (ticketRead.size < MAX_HELD_TICKETS || ticketRead.has(req.url)) ticketRead.set(req.url, Date.now());
          const h = heldTickets.get(req.url), age = h ? Date.now() - h.at : Infinity;
          if (h && (age <= TICKET_HOLD_MS || age <= QUIET_HOLD_MS || (age <= STALL_HOLD_MS && (unanswered.has(req.url) || readerHeld(p)))) && (h.change >= fenceOf(p) || readerHeld(p) || unanswered.has(req.url)) && !RUNNING_PREVIEW.test(h.body.toString())) {
            if (age > SUM_FRESH_MS) refreshSum(req.url, p);
            res.writeHead(200, { ...h.headers, 'content-length': h.body.length, 'x-answered-by': 'front', 'x-read-by': 'reader', 'x-sum-stale': '1', ...awayHeaders() });
            return void res.end(h.body);
          }
        }
        if (req.method === 'GET' && owner && HELD_TICKET.test(p) && slots.some(x => x.up) && !(!proxied && kept.get(req.url)?.change >= saved && !kept.get(req.url).body.includes('"preview"'))) return void viaReader(req, res, later ?? (() => keptRead(req, res, req.url, true)), 'reader', true, (body, h, at) => { if (!proxied && !req.headers.origin) keepSum(req.url, body, h, at); });
        // A sum kept in this thread is sent from memory; an older one is asked again of the reader, and a read with none waits for the reader as before.
        if (req.method === 'GET' && owner && !proxied && !req.headers.origin && slots.some(x => x.up) && SUM_ROUTES.test(req.url)) {
          if (sumRead.size < MAX_SUMS || sumRead.has(req.url)) sumRead.set(req.url, Date.now());
          if (CONFIG_READ.test(req.url) && !sumKept.has(req.url) && savedConfig && Date.now() - savedConfig.at <= STALL_HOLD_MS) { // right after a save: the reader's answer if it comes within 40 ms, else the save's own copy
            refreshSum(req.url, p);
            const until = Date.now() + SAVED_WAIT_MS, send = e => { res.writeHead(200, { ...e.headers, 'content-length': e.body.length, 'x-answered-by': 'front', 'x-read-by': 'reader', 'x-sum-stale': '1', ...awayHeaders() }); res.end(e.body); };
            const look = () => { if (res.destroyed) return; const got = sumKept.get(req.url); if (got) return send(got); if (Date.now() >= until) return send(savedConfig); setTimeout(look, 5); };
            return void look();
          }
          let e = sumKept.get(req.url); if (!e) { const c = prefixCopy(req.url); if (c) { sumKept.set(req.url, c); e = c; } }
          const age = e ? Date.now() - e.at : Infinity;
          const stalled = (unanswered.has(req.url) || readerHeld(p)) && age <= STALL_HOLD_MS; // the reader has not answered the ask for a newer copy, or is held by a pass: this copy is the best there is, also when the window saved after it (the 15 s hold waited 1 s live)
          if (e && (age <= (TIMED_SUM.test(req.url) ? METER_QUIET_MS : QUIET_HOLD_MS) || stalled) && (TIMED_SUM.test(req.url) || e.change >= ownSaved || age <= SUM_BEHIND_MS || stalled) && (!CONFIG_READ.test(req.url) || age <= SUM_BEHIND_MS || stalled)) { // the settings also move with a pause the engine itself begins: a copy is sent only while it is that young, or while the reader is held // a meter moves with the clock, not with a change of the board
            if (age > SUM_FRESH_MS || e.change < saved) refreshSum(req.url, p);
            res.writeHead(200, { ...e.headers, 'content-length': e.body.length, 'x-answered-by': 'front', 'x-read-by': 'reader', 'x-sum-stale': '1', ...awayHeaders() }); // a copy from memory may be older than the board: it is marked, as the reader marks its own
            return void res.end(e.body);
          }
          return void viaReader(req, res, () => { const old = sumKept.get(req.url); if (old && !proxied && Date.now() - old.at <= SUM_LAST_RESORT_MS && !RUNNING_PREVIEW.test(old.body.toString())) { refreshSum(req.url, p); return sendHeld(res, old); } return kept.has(req.url) ? keptRead(req, res, req.url, false) : pass(req, res); }, 'reader', false, (body, h, at) => { unanswered.delete(req.url); keepSum(req.url, body, h, at); });
        }
        // The slow reads: the reader thread answers whenever it is up; the kept answer or the engine only when it is not or did not.
        if (req.method === 'GET' && owner && slots.some(x => x.up) && READER_LISTS.test(p)) return void viaReader(req, res, later ?? (() => (kept.has(req.url) ? keptRead(req, res, req.url, false) : pass(req, res))), 'reader', false, CI_READ.test(p) ? body => { if (body.includes('"ci_stale":true')) askEngineCi(req.url); } : undefined); // the engine answers this one read: a kept copy would have it work the route out again after each change
        // The ticket list through a proxy: the reader thread (the front's copy was made for a read with no proxy, and its headers are that read's).
        // A read with no proxy keeps the front's ready copy: a page the front does not hold yet is kept from the engine, never worked out by the reader each time.
        if (req.method === 'GET' && owner && p === '/api/tickets' && proxied && slots.some(x => x.up)) return void viaReader(req, res, later, 'reader');
        if (req.method === 'GET' && owner && !proxied && !req.headers.origin && ENGINE_KEPT.test(p)) return void engineCopy(req, res);
        // A list query the front does not keep yet (a state, another page size) is answered by the reader thread from the database, not by the engine's busy
        // thread, and is kept from then on. A read that has no reader falls back to the engine as before.
        if (req.method === 'GET' && owner && !proxied && !req.headers.origin && req.url === WHOLE_SHORT && !kept.has(req.url)) {
          const w = wholeFromPages();
          if (w) { keepRead(req.url, req.url, { ...w.headers, 'x-change': String(w.change) }, w.body); res.writeHead(200, { ...w.headers, 'content-length': w.body.length, 'x-answered-by': 'front', 'x-read-by': 'kept', ...awayHeaders() }); return void res.end(w.body); }
        }
        if (req.method === 'GET' && owner && !proxied && !req.headers.origin && p === '/api/tickets' && !kept.has(req.url) && !down() && slots.some(x => x.up)) {
          const l = heldList(req.url);
          if (l && (l.age <= QUIET_HOLD_MS || readerHeld(p) || slots[2].busy > 0 || slots[2].building)) { if (l.age > SUM_FRESH_MS) refreshSum(req.url, p); return void sendHeld(res, l.e); }
        }
        if (req.method === 'GET' && owner && !proxied && !req.headers.origin && p === '/api/tickets' && !kept.has(req.url) && !down() && slots.some(x => x.up)) return void viaReader(req, res, () => keptRead(req, res, req.url, false), 'reader', false, (body, h, at) => { keepSum(req.url, body, h, at); if (!kept.has(req.url)) keepRead(req.url, req.url, h, body); });
        if (req.method === 'GET' && owner && !proxied && (KEPT.test(p) || one)) return void keptRead(req, res, req.url, one);
        if ((req.method === 'PUT' || req.method === 'DELETE') && owner && !proxied && LAYOUT_SAVE.test(p) && slots.some(x => x.up)) return layoutSave(req, res, p);
        if (req.method === 'POST' && owner && !proxied && (ANSWER_SAVE.test(p) || LANE_SAVE.test(p) || CONFIG_SAVE.test(p)) && slots.some(x => x.up)) return layoutSave(req, res, p);
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          // The engine is away: a save gets the answer at once, so the window can hold it and send it again.
          if (down()) return refuseAway(res, req);
          // A save: passed on; its answer carries the change number, and the helper is woken as the answer passes.
          return pass(req, res, { onAnswer: a => { if (/^\/api\/config(\/|$)/.test(p)) { configSavedAt = Date.now(); const before = sumKept.get('/api/config'); for (const k of [...sumKept.keys()]) if (CONFIG_READ.test(k)) sumKept.delete(k); if (p === '/api/config' && a.statusCode === 200 && before) settingsAfterSave(a, before); } const c = Number(a.headers['x-change']); if (c > saved) saved = c; if (owner) { if (c > ownSaved) ownSaved = c; noteSave(p, c); } warmSums(); helper?.postMessage({ type: 'wake' }); } });
        }
      }
      if (p.startsWith('/api/') && down()) return refuseAway(res, req);
      // The version is the engine's answer to the newest probe (one each probeMs), so this read never waits behind a save on the engine's thread.
      if (req.method === 'GET' && req.url === '/api/version' && !proxied && !req.headers.origin && versionRead && Date.now() - versionRead.at < probeMs * 3) {
        res.writeHead(200, { ...versionRead.headers, 'content-length': versionRead.body.length, 'x-answered-by': 'front', ...awayHeaders() });
        return void res.end(versionRead.body);
      }
      pass(req, res);
    } catch (e) { log('front', e); if (!res.headersSent) refuse(res, 500, 'internal error'); }
  });
  const ciAsked = new Map(); // address -> when the engine was last asked to renew it
  function askEngineCi(key) {
    const now = Date.now();
    if (now - (ciAsked.get(key) ?? 0) < ENGINE_FRESH_MS || down()) return;
    ciAsked.set(key, now);
    if (ciAsked.size > MAX_ENGINE_KEPT) ciAsked.delete(ciAsked.keys().next().value);
    const up = request({ socketPath: socket, path: key, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${token}` } }, a => a.resume());
    up.on('error', () => {});
    up.setTimeout(silentMs, () => up.destroy());
    up.end();
  }
  // The engine's last answer to a read only it can answer, sent from memory; an older one is asked of the engine again, never waited for.
  function engineCopy(req, res) {
    const key = req.url, e = engineKept.get(key), age = e ? Date.now() - e.at : Infinity;
    const ask = answer => {
      if (engineAsking.has(key)) return answer?.(null);
      engineAsking.add(key);
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k)));
      const up = request({ socketPath: socket, path: key, method: 'GET', headers }, a => {
        const parts = [];
        a.on('data', c => parts.push(c));
        a.on('error', () => { engineAsking.delete(key); answer?.(null); });
        a.on('end', () => {
          engineAsking.delete(key); away = 0;
          const body = Buffer.concat(parts), out = Object.fromEntries(Object.entries(a.headers).filter(([k]) => !HOP.has(k)));
          const got = { at: Date.now(), status: a.statusCode, headers: out, body };
          if (a.statusCode === 200 || ENGINE_REFUSALS.has(a.statusCode)) { if (engineKept.size >= MAX_ENGINE_KEPT && !engineKept.has(key)) engineKept.delete(engineKept.keys().next().value); engineKept.set(key, got); }
          answer?.(got);
        });
      });
      up.on('error', e2 => { engineAsking.delete(key); failed(e2); answer?.(null); });
      up.setTimeout(silentMs, () => up.destroy(new Error('engine silent')));
      up.end();
    };
    const when = e && engineHold(key, e);
    if (e && age <= when.hold) {
      if (age > when.fresh) ask();
      res.writeHead(e.status, { ...e.headers, 'content-length': e.body.length, 'x-answered-by': 'front', 'x-read-by': 'kept', ...awayHeaders() });
      return void res.end(e.body);
    }
    if (down()) return refuseAway(res, req);
    // No copy yet: this read waits for the engine, as it did, and is the copy of the next. A read that finds the engine already asked passes on to it.
    if (engineAsking.has(key)) return pass(req, res);
    let gone = false; res.on('close', () => { gone = true; });
    ask(got => {
      if (gone || res.destroyed) return;
      if (!got) return refuseAway(res, req);
      res.writeHead(got.status, { ...got.headers, 'content-length': got.body.length, 'x-read-by': 'engine', ...awayHeaders() });
      res.end(got.body);
    });
  }
  // A kept read (a list, or a ticket when the reader thread is not up or did not answer): the last ready answer, or the engine's.
  function keptRead(req, res, key, one) {
    const k = kept.get(key);
    const send = k => {
      k.used = Date.now();
      res.writeHead(k.status, { ...k.headers, 'content-length': k.body.length, 'x-answered-by': 'front', 'x-read-by': 'kept', ...awayHeaders() });
      res.end(k.body);
    };
    if (k && (!one || (k.change >= saved && !k.body.includes('"preview"')))) return void send(k); // ready: send the bytes now, however busy the engine is
    if (one && k && !k.body.includes('"preview"') && helper && !down()) {
      // The kept answer is older than the last save: the helper is asking for a newer one. Wait for it a moment, then ask the engine.
      const list = waiting.get(key) ?? new Set(); waiting.set(key, list);
      const done = () => {
        clearTimeout(timer); list.delete(done); if (!list.size) waiting.delete(key);
        const n = kept.get(key);
        if (res.destroyed) return;
        if (n && n.change >= saved && !n.body.includes('"preview"')) send(n);
        else if (down()) refuseAway(res, req);
        else remember(req, res, key, req.url);
      };
      const timer = setTimeout(done, freshMs); timer.unref?.();
      list.add(done); res.on('close', () => { clearTimeout(timer); list.delete(done); });
      return;
    }
    if (down()) return refuseAway(res, req);
    return remember(req, res, key, req.url);
  }
  server.on('clientError', (_e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy(); });
  const sweep = setInterval(() => { const t = Date.now(); for (const [k, v] of kept) if (t - v.used > KEEP_UNUSED_MS) { kept.delete(k); helper?.postMessage({ type: 'drop', key: k }); } }, 60_000);
  sweep.unref();
  // The reads that failed or were given up are told to the engine once a second, as window time rows (a row it cannot take is sent again with the next).
  // The front's own thread gives no turn for a while (a block in its code, a collection of memory, a machine with no time to give it): every read it holds waits, those it answers from
  // memory too, and a read that waits before the front sees it is timed by no row of the front. A turn that comes more than SLOW_READ_MS late is one slow row of its own, so such a stall is read, not guessed.
  const LOOP_TICK_MS = 25; let loopAt = Date.now();
  const loopWatch = setInterval(() => { const now = Date.now(), late = now - loopAt - LOOP_TICK_MS; loopAt = now; if (late > SLOW_READ_MS && lostReads.length < MAX_REPORT) lostReads.push({ at: now, kind: 'slow', ms: late, ok: true, what: 'front-loop', why: 'front-loop' }); }, LOOP_TICK_MS);
  loopWatch.unref();
  const report = setInterval(() => { if (!lostReads.length || down()) return; const rows = lostReads.splice(0, 1000); sendToEngine('POST', '/api/window-times', { rows }).then(ok => { if (!ok) lostReads.unshift(...rows.slice(0, MAX_REPORT - lostReads.length)); }); }, REPORT_EVERY_MS);
  report.unref();
  // A probe of the engine every probeMs: a crash is seen in a second and a hang in silentMs, with no call of the window needed, and the first answer after it ends the away state, so the window goes on with no reload.
  let probing = false;
  const probe = setInterval(() => {
    if (probing) return;
    probing = true;
    const up = request({ socketPath: socket, path: '/api/version', method: 'GET' }, answer => {
      const parts = [];
      answer.on('data', c => parts.push(c));
      answer.on('end', () => { probing = false; away = 0; if (answer.statusCode === 200) versionRead = { headers: clean(answer.headers), body: Buffer.concat(parts), at: Date.now() }; flushLost(); });
    });
    const t = setTimeout(() => up.destroy(new Error('engine silent')), silentMs); t.unref?.();
    up.on('close', () => { clearTimeout(t); probing = false; });
    up.on('error', e => { gone(e); });
    up.end();
  }, probeMs);
  probe.unref();
  // The routes a reader thread answers are not kept from the start: nobody would read the kept copy, and each change made the engine work it out.
  server.start = () => { startHelper(); startReader(); if (ticketReader) for (const path of ALWAYS_WARM) sumRead.set(path, 0); for (const path of SEEDS.filter(x => !(ticketReader && READER_LISTS.test(x.split('?')[0])))) helper?.postMessage({ type: 'want', key: path, path }); };
  server.savedChange = () => saved;
  server.keptCount = () => kept.size;
  server.reading = reading;
  server.engineAway = () => away;
  server.ticketReaderUp = () => readerUp();
  server.killHelper = () => helper?.terminate(); // a fault round of the tests
  server.helperUp = () => !!helper;
  server.readersUp = () => slots.filter(x => x.up).length;
  server.holdReader = (i, ms, building = false) => slots[i]?.worker?.postMessage({ type: 'hold', ms, building }); // for the test of a reader thread that is busy: it works for ms, answering nothing
  server.readerBusy = i => slots[i]?.busy ?? 0; // for the tests: reads in flight on a reader thread
  server.failReader = i => slots[i]?.worker?.emit('message', { type: 'failed', error: 'asked to fail' }); // for the test of a reader that failed
  server.killTicketReader = () => slots[0]?.worker?.terminate(); // a fault round of the tests
  const close = server.close.bind(server);
  // The helper is told to stop and ends on its own a little later; close calls back once both the port and the helper are done.
  server.close = cb => {
    closing = true; clearInterval(sweep); clearInterval(report); clearInterval(loopWatch); clearInterval(probe); clearInterval(warmTimer); helper?.postMessage({ type: 'stop' });
    for (const x of slots) { x.up = false; x.worker?.postMessage({ type: 'stop' }); } readerAgent.destroy();
    const gone = Promise.all([helperGone, ...slots.map(x => new Promise(ok => { if (!x.worker) return ok(); x.worker.once('exit', ok); }))]).then(() => { dropReaderDir(); process.removeListener('exit', dropReaderDir); });
    return close(e => { gone.then(() => cb?.(e)); });
  };
  return server;
}
