// Burst cells on Railway (adapters.agent.burst.railway): while the burst is open (src/burst.mjs: from the engine's first tick until
// endsAt, unless it is stopped), each tick starts, watches and stops
// Railway instances of one service, through Railway's GraphQL API. Each instance that is up is one slot of the third place, `burst`
// (src/place.mjs). Cells are on demand: a cell starts only when a ticket waits for one (burst:want, written by the controller), and
// never more than the limit (the app's, else burst.cells) or maxCells at once, whatever asks. The stop rules, on every tick:
//   - a cell that held no run for idleMinutes stops; with nothing running or waiting no instance stays up;
//   - every cell stops at endsAt, and when the burst closes for any reason; the burst stays open when its last cell stops, so
//     the next ticket that waits starts the next cell;
//   - the burst stops when the cost of one hour (the cell-hours of that hour x dollarsPerCellHour) passes maxDollarsPerHour; the
//     hours are counted from the first cell-time of the burst, and each one starts again from $0; it then stays stopped, with
//     one alarm, until the owner starts it again (`outcome-factory burst start`);
//   - a cell not up within upMinutes (default 10) of its start is dropped, and the burst goes on with the rest;
//   - a cell that goes down while it holds a run is not used again: the run goes back to the queue (src/place.mjs farLost).
// A stop asks Railway to remove the instance, then reads the project to confirm it is gone: one read for all the cells stopped in
// that pass. One that is still listed is asked again after 1, 2, 4 ... minutes, at most one hour, and raises one alarm at its third read (the owner's stop too: one read that still shows it is lag). The owner's off switch (`outcome-factory burst stop`, POST /api/burst/stop) is stopNow: it closes
// the burst and stops every cell at once, a busy one too, and no burst opens until the owner starts it again. The token is read from the vault (src/secrets.mjs) and masked in every
// text that leaves.
// Railway's live answers (read 2026-12-22): serviceDuplicate answers with the template's own id, and the copy shows in the project
// a few seconds later, with no address and, when the template was deployed by an upload, no code. So a start reads the project
// before and after the duplicate and takes the new service, gives it an address, and uploads the code (`upload`). The template
// service is never a cell and is never deleted.
// Railway's rate limit (docs.railway.com/integrations/api: 1000 calls an hour on the Hobby plan): a 429 holds every Railway call,
// of the tick and of the off switch, until the time Railway names (Retry-After, else X-RateLimit-Reset), or with a growing wait of
// 1, 2, 4 ... minutes, at most one hour, when it names none. The hold is a database row, so it outlives a restart; it has one log
// line, and GET /api/cells shows it. When it ends, the stops go first, then the starts. An up cell's health is read once a minute,
// a starting cell's every 30 seconds, whatever the tick rate: one busy hour with 4 cells and one cell never confirmed gone is about
// 260 calls (tests/burst-railway-limit.test.mjs), under half of the Hobby limit.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardedReader, mask } from '../../src/secrets.mjs';
import { runTree } from '../exec.mjs';
import { openBurst, closeBurst, stopBurst, cellMajor, cellStarted, railwayHeld, CELL, WANT, LOST, JOB, COST, HELD } from '../../src/burst.mjs';
import { burstCells, limitOf, jobLeft, cellSaving, CELLSAVE } from './cells.mjs';
import { PLACE } from './remote.mjs';
import { cellIdOf, cellsKey } from '../hosts.mjs';
import { sleep, HOUR, MINUTE, clock } from '../../src/time.mjs';
import { OPEN_RUN } from '../../src/stage.mjs';
import { backoff } from '../../src/until.mjs';

export const API = 'https://backboard.railway.com/graphql/v2';
const SPEND = 'burst:spend:'; // burst:spend:<burst id> = { ms, at, from, hourMs }: the cell-time the burst ran so far, and in the hour that began at `from`
const CHECK = { starting: 30_000, up: MINUTE }; // how often a cell's health is read
const RESCUE_TRIES = 3; // reads of a cell's Pool Shark records before it is removed without them
const LEAK_GRACE = 15 * 60_000; // Railway lists a removed instance for a while: no alarm for a cell until its stop is this old
const STOPS = new Set(['stopping', 'leaked', 'dead']); // a cell told to stop that is not confirmed gone yet
const PENDING = 'burst:railway:pending'; // { before, at, nextAt }: a start that asked for a copy and did not see it; the next sweeps look for it
const IMAGE = 'burst:image'; // { good, bad }: the last ref whose cell came up, and the newest ref whose image build failed
const FAILS = 'burst:railway:fails'; // { n, reason, nextAt }: the starts that failed in a row, the last reason, and when the next start may go
const FAILING = 'burst:railway:failing'; // the alarm of 3 failed starts in a row
const LEAK = 'burst:leak:'; // the alarm key of a cell Railway did not confirm gone
const STARVED = 'burst:starved', WAITED = 'burst:waited', FAIL = 'burst:railway:fail'; // the alarm of a ticket that waits with no cell; since when; the last start's fault
// A run in an open state keeps its place on a cell (src/place.mjs).
const UP = new Set(['SUCCESS']);
const STARTING = new Set(['BUILDING', 'DEPLOYING', 'INITIALIZING', 'QUEUED', 'WAITING', 'NEEDS_APPROVAL']);

const Q = {
  start: 'mutation cellStart($environment: String!, $service: String!) { serviceDuplicate(environmentId: $environment, serviceId: $service) { id } }',
  health: 'query cellHealth($environment: String!, $id: String!) { deployments(first: 1, input: { environmentId: $environment, serviceId: $id }) { edges { node { id status staticUrl } } } }',
  buildLog: 'query cellBuildLog($id: String!) { buildLogs(deploymentId: $id, limit: 100) { message severity } }',
  domain: 'mutation cellDomain($environment: String!, $id: String!) { serviceDomainCreate(input: { environmentId: $environment, serviceId: $id }) { domain } }',
  stop: 'mutation cellStop($environment: String!, $id: String!) { serviceDelete(id: $id, environmentId: $environment) }',
  image: 'mutation cellImage($environment: String!, $id: String!, $image: String!) { serviceInstanceUpdate(environmentId: $environment, serviceId: $id, input: { source: { image: $image } }) }',
  list: 'query cellList($project: String!) { project(id: $project) { services { edges { node { id } } } } }',
};

// The GraphQL calls. token(): the token, read when first needed. Every error is masked before it leaves. upload: { repo, ref, paths,
// dockerfile, cli }: the code of a cell, sent to each copy with `railway up`: the paths of that git repository at ref, the Dockerfile
// (default `Dockerfile`) and every path its COPY and ADD lines name, so a new COPY line needs no change of `paths`. wait, tries: how
// often a start reads the project for the copy.
// The paths a Dockerfile takes from the build context: its COPY and ADD lines, but not a `--from=` one, a URL or a variable.
export function copiedPaths(text) {
  const out = [];
  for (const line of text.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const m = /^\s*(?:COPY|ADD)\s+(.*)$/i.exec(line);
    if (!m) continue;
    let rest = m[1].trim(), from = false;
    while (rest.startsWith('--')) { const f = /^(\S+)\s*(.*)$/.exec(rest); from ||= /^--from=/i.test(f[1]); rest = f[2]; }
    let parts = rest.split(/\s+/);
    if (rest.startsWith('[')) { try { parts = JSON.parse(rest); } catch { continue; } }
    if (!from) for (const p of parts.slice(0, -1)) { const q = String(p).replace(/^\.?\//, ''); if (q && !/^[a-z]+:\/\//i.test(q) && !q.includes('$')) out.push(q); }
  }
  return out;
}

// The last error line of an image build, from the lines Railway holds of it: the last one marked an error, else the last one.
const buildError = logs => {
  const lines = (logs ?? []).map(l => ({ t: String(l?.message ?? '').trim(), bad: /error/i.test(String(l?.severity ?? '')) })).filter(l => l.t);
  const l = lines.findLast(l => l.bad) ?? lines.at(-1);
  return l ? mask(l.t).slice(0, 300) : null;
};

// The wait a 429 names, in ms from now, or null: Retry-After (seconds or a date), else X-RateLimit-Reset (epoch seconds or ms, or a date).
function waitOf(h) {
  const ms = (v, at) => { const t = at(v); return Number.isFinite(t) && t >= 0 ? Math.min(t, 2 * HOUR) : null; };
  const n = v => Number(v);
  const after = h.get('retry-after'), reset = h.get('x-ratelimit-reset');
  return (after ? ms(after, v => Number.isFinite(n(v)) ? n(v) * 1000 : Date.parse(v) - Date.now()) : null)
    ?? (reset ? ms(reset, v => (Number.isFinite(n(v)) ? (n(v) > 1e12 ? n(v) : n(v) * 1000) : Date.parse(v)) - Date.now()) : null);
}

// A 429 also holds the calls of this one client until that wait (else a minute): a call in that time throws `held` at once and
// reaches no network, as Railway's API page asks. now: its clock (the engine's database clock in tests).
export function railwayApi({ api = API, project, environment, service, token, fetch = globalThis.fetch, upload, image, was, run = runTree, wait = 2000, tries = 30, now = Date.now, log = () => {} }) {
  let heldUntil = 0, fetchedAt = -Infinity;
  const ask = async (query, variables) => {
    if (now() < heldUntil) throw Object.assign(new Error(`Railway asked to wait until ${clock(heldUntil, { now: now() })} (too many calls): no call made`), { held: true });
    const t = await token();
    let res, body;
    try {
      res = await fetch(api, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30_000) });
      body = await res.json().catch(() => ({}));
    } catch (e) { throw new Error(mask(`Railway did not answer: ${e.message ?? e}`).replaceAll(t, '[secret]')); }
    if (res.status === 429 || body.errors?.some(e => e.extensions?.code === 'RATE_LIMITED')) {
      const afterMs = waitOf(res.headers);
      heldUntil = now() + (afterMs ?? MINUTE);
      throw Object.assign(new Error('Railway refused the call (429): too many requests'), { limited: true, afterMs });
    }
    if (!res.ok || body.errors?.length) throw new Error(mask(`Railway refused the call (${res.status}): ${body.errors?.[0]?.message ?? res.statusText}`).replaceAll(t, '[secret]'));
    return body.data ?? {};
  };
  // was: the project the cells ran in before (burst.railway.was). Its cells are read and stopped where they are until the last one is
  // gone, and none starts there; its own cell service is never listed, so nothing stops it.
  const idsIn = async p => new Set(((await ask(Q.list, { project: p })).project?.services?.edges ?? []).map(e => e.node?.id));
  let old = null; // the services of `was`, as last listed
  const oldIds = async () => { const s = await idsIn(was.project); s.delete(was.service); return (old = s); };
  const ids = async () => { const here = await idsIn(project); return was ? new Set([...here, ...await oldIds()]) : here; };
  const homeOf = async id => (was && (old ?? await oldIds()).has(id) ? was.environment : environment);
  // The folder of the code at ref: the Dockerfile, the paths it copies and the paths of the setting. A path that is not at ref stops
  // the start here, before a copy is made, with the image's own fault (image: true).
  // The paths of the upload at ref: the Dockerfile, what it copies and the paths of the setting.
  const pathsAt = async ref => {
    const dockerfile = upload.dockerfile ?? 'Dockerfile';
    const text = await run('git', ['-C', upload.repo, 'show', `${ref}:${dockerfile}`], { timeout: 60_000 }).catch(() => null);
    return [...new Set([...(text == null ? [] : [dockerfile, ...copiedPaths(String(text))]), ...upload.paths])];
  };
  // The upload repository is fetched from its remote (the part of the ref before the slash), so a commit that is only there is
  // uploaded. A start always fetches; a read for the stop rules at most once a minute. A fetch that fails is said in the log and
  // the work goes on with the commit that is there.
  const refresh = async force => {
    const remote = String(upload?.ref ?? 'origin/main').split('/')[0];
    if (!upload || !String(upload.ref ?? 'origin/main').includes('/') || (!force && now() - fetchedAt < MINUTE)) return;
    fetchedAt = now();
    try { await run('git', ['-C', upload.repo, 'fetch', '--quiet', remote], { timeout: 120_000 }); }
    catch (e) { log(mask(`burst cell: git fetch of ${remote} failed (${String(e.message ?? e).slice(0, 200)}); the cell starts on the commit that is here`)); }
  };
  const prepare = async ref => {
    const dir = mkdtempSync(join(tmpdir(), 'of-cell-'));
    try {
      const paths = await pathsAt(ref);
      await run('git', ['-C', upload.repo, 'archive', '-o', join(dir, 'cell.tar'), ref, '--', ...paths], { timeout: 120_000 });
      await run('tar', ['-xf', 'cell.tar'], { cwd: dir, timeout: 120_000 });
      rmSync(join(dir, 'cell.tar'), { force: true });
      return dir;
    } catch (e) { rmSync(dir, { recursive: true, force: true }); throw Object.assign(new Error(mask(`the image needs files that are not at ${ref}: ${e.message ?? e}`)), { image: true }); }
  };
  const send = async (id, dir) => {
    const t = await token();
    try {
      await run(upload.cli ?? 'railway', ['up', '--detach', '--project', project, '--environment', environment, '--service', id], { cwd: dir, env: { RAILWAY_API_TOKEN: t }, timeout: 300_000 });
    } catch (e) { throw new Error(mask(`the code did not reach the cell: ${e.message ?? e}`).replaceAll(t, '[secret]')); }
  };
  const built = {
    template: service,
    heldUntil: () => heldUntil,
    // The commit the upload's ref names now, or null.
    // fresh: fetch the remote first (a start does).
    head: async (fresh = false) => upload ? (await refresh(fresh), String(await run('git', ['-C', upload.repo, 'rev-parse', '--verify', `${upload.ref ?? 'origin/main'}^{commit}`], { timeout: 60_000 }).catch(() => '')).trim() || null) : null,
    // Did a file the upload holds change between two commits? Unknown commits count as no change.
    changed: async (from, to) => {
      if (!upload || !from || !to || from === to) return false;
      try { return String(await run('git', ['-C', upload.repo, 'diff', '--name-only', from, to, '--', ...await pathsAt(to)], { timeout: 60_000 })).trim() !== ''; } catch { return false; }
    },
    // The new service in the project, never the template. A copy with no address or code is removed by the caller (e.cell).
    // noted(before): called with the services before the copy is asked for, so a start cut off after it is found again.
    // ref: the commit to upload (default the upload's ref).
    start: async (noted = () => {}, ref = upload?.ref ?? 'origin/main') => {
      const dir = upload ? await prepare(ref) : null;
      try {
        const before = await ids();
        noted([...before]);
        await ask(Q.start, { environment, service });
        let id = null;
        for (let i = 0; i < tries && !id; i++) {
          id = [...await ids()].find(x => x && x !== service && !before.has(x)) ?? null;
          if (!id) await sleep(wait);
        }
        if (!id) throw new Error(`Railway made no copy of the service in ${Math.round(tries * wait / 1000)} seconds`);
        try {
          await ask(Q.domain, { environment, id });
          if (dir) await send(id, dir);
        } catch (e) { throw Object.assign(e, { cell: id }); }
        return id;
      } finally { if (dir) rmSync(dir, { recursive: true, force: true }); }
    },
    // 'up' with its address, 'starting', or 'down'.
    health: async id => {
      const n = (await ask(Q.health, { environment: await homeOf(id), id })).deployments?.edges?.[0]?.node;
      if (!n) return { state: 'starting' };
      // An instance with no address yet cannot take a job: it is still starting.
      if (UP.has(n.status) && n.staticUrl) return { state: 'up', url: /^https?:\/\//.test(n.staticUrl) ? n.staticUrl : `https://${n.staticUrl}` };
      if (STARTING.has(n.status) || UP.has(n.status)) return { state: 'starting' };
      // A start that failed says why: the last error line of the image build.
      const error = n.id ? buildError((await ask(Q.buildLog, { id: n.id }).catch(e => { if (e.limited || e.held) throw e; return {}; })).buildLogs) : null;
      return { state: 'down', status: n.status, ...(error && { error }) };
    },
    stop: async id => ask(Q.stop, { environment: await homeOf(id), id }),
    list: ids,
  };
  if (!image) return built;
  let set = null; // the image this process last gave the template
  // Image mode (burst.railway.image = { name, version }): every cell starts from ONE published image, built once, and no code is
  // uploaded. The "ref" of a cell is the cell version it runs (cell/VERSION in this repository), which the engine's settings name.
  // A change outside cell/ never changes it, so a release of the engine alone makes no cell outdated. A cell takes runs while the
  // first part of its version is the wanted one or the one before it (the engine speaks both); an older one takes none. Every cell
  // whose version differs at all is replaced once idle.
  return {
    ...built,
    head: async () => String(image.version),
    changed: async (from, to) => !!from && !!to && from !== to,
    takes: (cell, wanted) => !wanted || (!!cell && [0, 1].includes(cellMajor(wanted) - cellMajor(cell))),
    // The template names the image and has no instance of its own; a copy takes its image, variables and limits and starts at once
    // (read live, 2026-12-25). So the template is moved to the wanted version first, once, and a copy needs no code and no second start.
    start: async (noted = () => {}, ref = String(image.version)) => {
      const want = `${image.name}:${ref}`;
      if (set !== want) { await ask(Q.image, { environment, id: service, image: want }); set = want; }
      return built.start(noted);
    },
  };
}


// The provider the controller calls on each tick. settings: the burst.railway block (src/burst.mjs railwayOf); vaults:
// adapters.agent.secretVaults; reader: how a vault item is read (src/secrets.mjs opReader). paceMs: the least time between two ticks
// that call Railway; the engine ticks about every two seconds, and one health read a cell each tick passed Railway's hourly limit
// (src/engine.mjs sets it). A tick while Railway holds the calls (a 429) makes no call (cellTick), and the hold has one log line.
export function railwayCells({ settings, finish = [], vaults = [], reader, fetch, run, wait, tries, now, paceMs = 0, rescue = null, removed = null, log = () => {} }) {
  let held = null, last = -Infinity;
  const read = guardedReader([{ env: 'RAILWAY_TOKEN', ...settings.token }], vaults, reader);
  const token = async () => (held ??= await read(settings.token));
  const api = Object.assign(railwayApi({ ...settings, token, fetch, run, wait, tries, now, log: t => log(mask(t)) }), rescue && { rescue }, removed && { removed });
  const say = t => log(mask(t));
  const tick = async (db, burst) => {
    if (db.now() - last < paceMs) return;
    last = db.now();
    return cellTick(db, burst, { api, say, finish, upMs: (settings.upMinutes ?? 10) * 60_000 });
  };
  return { api, paceMs, tick, stopNow: (db, why) => stopNow(db, { api, say }, why) };
}

const save = (db, c) => db.kvJson(`${CELL}${c.id}`, c);
const json = (db, key, or) => { try { return db.kvJson(key) ?? or; } catch { return or; } };

// A start that failed: the 3rd in a row raises one alarm with the reason, and from then on the next start waits 1, 2, 4 ... minutes,
// at most 15. A cell that comes up ends the count and clears the alarm.
function startFailed(db, reason) {
  const n = json(db, FAILS, { n: 0 }).n + 1, wait = n >= 3 ? Math.min(15, 2 ** (n - 3)) * MINUTE : 0;
  db.kvJson(FAILS, { n, reason, nextAt: db.now() + wait });
  if (n >= 3 && !db.alarms().some(a => a.key === FAILING)) db.alarm({ key: FAILING, text: `${n} Railway cells in a row failed to start: ${reason}. The next start waits ${wait / MINUTE} minutes, and each failure after this one doubles the wait, up to 15 minutes; it clears when a cell is up.`, until: db.now() + wait, cause: 'start-failed' });
}
const startedUp = db => {
  db.kvDelete(FAILS);
  if (db.alarms().some(a => a.key === FAILING)) db.clearAlarm(FAILING);
};

// Every Railway call goes through the hold: while it lasts a call throws `held` and goes nowhere. A 429 starts a hold, with one log
// line; the first call that passes after it ends the count of holds in a row.
function gated(db, api, say) {
  const g = fn => async (...a) => {
    const h = railwayHeld(db);
    if (h) throw Object.assign(new Error(h.why), { held: true });
    try {
      const r = await fn(...a);
      if (db.kv(HELD) !== null) db.kvDelete(HELD);
      return r;
    } catch (e) {
      if (!e.limited) throw e;
      const was = db.kvJson(HELD), n = (was?.n ?? 0) + 1;
      const ms = e.afterMs ?? backoff(n, MINUTE, HOUR), until = db.now() + ms;
      const at = clock(until, { now: db.now() }), why = `Railway limits the engine's calls (429 Too Many Requests): ${e.afterMs == null ? `the next call goes at ${at}, after a wait of ${Math.round(ms / MINUTE)} minutes` : `Railway asked to wait until ${at}, and no call goes before then`}`;
      db.kvJson(HELD, { until, n, why });
      say(why);
      throw Object.assign(e, { held: true });
    }
  };
  return { template: api.template, head: api.head, changed: api.changed, takes: api.takes, start: g(api.start), health: g(api.health), stop: g(api.stop), list: g(api.list), rescue: api.rescue, removed: api.removed };
}

// The cell is told to stop: the next sweep asks Railway to remove it. A cell already told keeps its wait.
const mark = (db, c, why) => { if (!STOPS.has(c.state)) save(db, { ...c, state: 'stopping', why, tries: 0, nextAt: db.now(), stopAt: db.now() }); };

// Each cell told to stop whose wait is over (every one with `all`) is asked to stop, then one read of the project confirms which
// are gone. Gone: its record goes. Not gone: one alarm, and it is asked again after 1, 2, 4 ... minutes, at most one hour. A record
// that names the template is only dropped. A start cut off after its copy was asked for (PENDING) is found here: the one new
// service in the project that no record names is that copy, and it is stopped like a cell. Returns cell id -> gone.
async function sweep(db, api, say, all = false) {
  const now = db.now(), out = new Map();
  for (const c of burstCells(db).filter(c => c.id === api.template)) {
    db.kvDelete(`${CELL}${c.id}`);
    say(`burst cell record ${c.id} named the template service: dropped, the service is kept`);
    out.set(c.id, true);
  }
  let due = burstCells(db).filter(c => STOPS.has(c.state) && (all || ((c.nextAt ?? 0) <= now && !cellSaving(db, c.id))));
  const lost = db.kvJson(PENDING);
  const look = lost && (lost.nextAt ?? 0) <= now;
  if (!due.length && !look) return out;
  const asked = new Set();
  // The cell's Pool Shark job records are fetched first, once for each cell. A fault is logged by the rescue and never keeps the cell.
  // A cell is marked fetched only when its records reached the receiver; a failed fetch is tried again a minute later, up to RESCUE_TRIES,
  // and the cell stays until then.
  const waits = new Set();
  for (const c of [...due]) if (!c.rescued) {
    const r = await Promise.resolve(api.rescue?.(c)).catch(() => null), n = (c.rescueTries ?? 0) + 1, ok = all || !api.rescue || r?.sent === true || n >= RESCUE_TRIES; // the owner's stop by hand never waits
    save(db, { ...c, rescueTries: n, rescued: ok, ...(!ok && { nextAt: now + MINUTE }) });
    if (!ok) waits.add(c.id);
  }
  due = due.filter(c => !waits.has(c.id)).map(c => db.kvJson(`${CELL}${c.id}`) ?? c); // the saved records, with the fetch marked
  if (!due.length && !look) return out;
  for (const c of due) { try { await api.stop(c.id); asked.add(c.id); } catch (e) { if (e.held) throw e; say(`burst cell ${c.id} stop: ${e.message}`); } }
  let ids = null;
  try { ids = await api.list(); } catch (e) { if (e.held) throw e; say(`burst cells not read after their stop: ${e.message}`); }
  for (const c of due) {
    if (ids && !ids.has(c.id)) {
      db.kvDelete(`${CELL}${c.id}`);
      db.kvDelete(`${JOB}${c.id}`);
      db.kvDelete(`${CELLSAVE}${c.id}`);
      if (db.alarms().some(a => a.key === `${LEAK}${c.id}`)) db.clearAlarm(`${LEAK}${c.id}`, { counted: false }); // Railway's own lag ended: the engine's retries worked, so no recovery for the repeat rule
      say(`burst cell ${c.id} stopped (${c.why})`);
      await Promise.resolve(api.removed?.(c, now)).catch(() => {}); // the removal is recorded beside the job records; a fault holds nothing
      out.set(c.id, true);
      continue;
    }
    // The lag of Railway's list counts from the first stop Railway answered, not from the mark: a stop held back for an hour (a 429 hold,
    // a failing call) is not an hour of lag. A cell whose stop never answered counts from its mark.
    const tries = (c.tries ?? 0) + 1, stopAt = c.stopAt ?? now, askedAt = c.askedAt ?? (asked.has(c.id) ? now : null); // a cell marked dead elsewhere (adapters/agent/cells.mjs) has no stopAt: its stop starts here
    save(db, { ...c, state: 'leaked', tries, stopAt, ...(askedAt !== null && { askedAt }), nextAt: now + backoff(tries, MINUTE, HOUR) });
    if (ids && tries >= 3 && now - (askedAt ?? stopAt) >= LEAK_GRACE && !db.alarms().some(a => a.key === `${LEAK}${c.id}`)) db.alarm({ key: `${LEAK}${c.id}`, text: `Railway did not confirm that the burst cell ${c.id} is gone after its stop (${c.why}). It may still cost money: the engine asks again after a growing wait, at most one hour; check the Railway project.` });
    out.set(c.id, false);
  }
  if (look && ids) {
    const known = new Set(burstCells(db).map(c => c.id)), copies = [...ids].filter(x => x && x !== api.template && !known.has(x) && !lost.before.includes(x));
    if (copies.length === 1) save(db, { id: copies[0], state: 'stopping', why: 'its start was cut off', stopAt: now, url: null, startedAt: lost.at, upAt: null, idleSince: null, run: null, tries: 0, nextAt: now });
    else if (copies.length > 1) say(`a burst cell start was cut off, and ${copies.length} services in the Railway project are new: none is stopped; check the project`);
    if (copies.length || now - lost.at >= 10 * MINUTE) db.kvDelete(PENDING);
    else db.kvJson(PENDING, { ...lost, nextAt: now + MINUTE });
  }
  return out;
}

// The runs that hold a burst cell now: cell id -> run id.
const runsOn = db => new Map(db.runsIn('running').map(r => [String(db.kv(`${PLACE}${r.id}`)), r.id]).map(([at, id]) => [cellIdOf(at), id]).filter(([cell]) => cell !== null));

// The owner's off switch: the open burst closes and every cell stops now, each stop confirmed with Railway. A run a cell held goes
// back to the queue (src/place.mjs farLost). Returns { closed, cells: [{ id, gone }], held? }; a cell not confirmed gone has its alarm, and
// the tick asks again. While Railway limits the calls no stop goes out: each cell is not gone, `held` says why, and the tick stops it
// after the hold.
// No burst opens until the owner starts it again (src/burst.mjs startBurst).
export async function stopNow(db, { api, say = () => {} }, why = 'by hand') {
  const closed = stopBurst(db, why), held = runsOn(db), g = gated(db, api, say), ids = burstCells(db).map(c => c.id);
  for (const c of burstCells(db)) {
    const run = held.get(c.id);
    if (run) { db.kvDelete(`${PLACE}${run}`); db.kv(`${LOST}${run}`, c.id); }
    mark(db, run ? { ...c, run: null } : c, why);
  }
  let gone = new Map();
  try { gone = await sweep(db, g, say, true); } catch (e) { if (!e.held) throw e; }
  const h = railwayHeld(db);
  return { closed, cells: ids.map(id => ({ id, gone: gone.get(id) ?? false })), ...(h && { held: h.why }) };
}

// One tick of the cells. While Railway limits the calls it does nothing; a 429 in the middle ends it there.
export async function cellTick(db, burst, { api, say = () => {}, finish = [], upMs = 10 * 60_000 }) {
  if (!burst) return;
  if (!railwayHeld(db)) try { await cellPass(db, burst, { api: gated(db, api, say), say, finish, upMs }); } catch (e) { if (!e.held) throw e; }
  starved(db, burst);
}

// A ticket that has waited 2 minutes for a Railway cell while there is room for one and none is starting or free: one alarm on the
// board with the reason (the hold, the last start's fault, or the cells not confirmed gone). It clears when a cell serves the wait.
function starved(db, burst) {
  const cells = burstCells(db), runOn = runsOn(db), now = db.now();
  const ready = cells.filter(c => (c.state === 'up' || c.state === 'starting') && !runOn.has(c.id) && !c.older).length; // an outdated cell serves no wait
  const busy = cells.filter(c => c.state === 'up' && runOn.has(c.id)).length;
  const short = openBurst(db) && Number(db.kv(WANT) ?? 0) > ready && busy < Math.min(burst.maxCells, limitOf(db, cellsKey(), burst.cells));
  if (!short) {
    db.kvDelete(WAITED);
    if (db.alarms().some(a => a.key === STARVED)) db.clearAlarm(STARVED, { counted: false }); // the wait ended by itself: no recovery
    return;
  }
  const since = Number(db.kv(WAITED) ?? 0) || (db.kv(WAITED, now), now);
  if (now - since < 2 * MINUTE || db.alarms().some(a => a.key === STARVED || a.key === FAILING)) return; // the failing alarm says why
  const stops = cells.filter(c => STOPS.has(c.state)).length;
  if (stops && !railwayHeld(db) && !db.kv(FAIL) && cells.every(c => !STOPS.has(c.state) || now - (c.askedAt ?? c.stopAt ?? now) < LEAK_GRACE)) return; // cells still listed after a recent stop are lag: the wait clears itself
  const why = railwayHeld(db)?.why ?? db.kv(FAIL) ?? (stops ? `${stops} cell${stops === 1 ? ' is' : 's are'} not confirmed gone and count against maxCells (${burst.maxCells})` : 'no start was asked for on the last ticks');
  db.alarm({ key: STARVED, text: `A ticket has waited ${Math.round((now - since) / MINUTE)} minutes for a Railway cell and none started: ${why}` });
}

async function cellPass(db, burst, { api, say, finish, upMs }) {
  const b = openBurst(db), now = db.now();
  const runOn = runsOn(db);
  const all = () => burstCells(db);
  const halt = (c, why) => mark(db, c, why);
  // A cell that was told to stop and is not gone yet is asked again once its wait is over: the stops go before any start.
  await sweep(db, api, say);
  const stopAll = async why => { for (const c of all()) mark(db, c, why); await sweep(db, api, say); };
  if (!b) return stopAll('the burst is closed');
  // The running cost: the cell-time of the cells that are starting or up, added on each tick, for the whole burst (ms) and for
  // the hour that runs now (hourMs). A new hour starts from $0: the cap is dollars in one hour, not dollars in the whole burst.
  const spendKey = `${SPEND}${b.id}`, spend = (db.kvJson(spendKey) ?? JSON.parse(`{"ms":0,"at":${now}}`));
  const added = Math.max(0, now - spend.at) * all().filter(c => c.state === 'up' || c.state === 'starting').length;
  if (spend.from === undefined || now - spend.from >= HOUR) { spend.from = now; spend.hourMs = 0; }
  else spend.hourMs += added;
  spend.ms += added;
  spend.at = now;
  db.kvJson(spendKey, spend);
  const dollars = spend.hourMs / HOUR * burst.dollarsPerCellHour;
  if (now >= burst.endsAt) { closeBurst(db, 'endsAt'); await stopAll('endsAt'); return; }
  if (dollars > burst.maxDollarsPerHour) {
    say(`burst ${b.id} stops: its cost this hour (${dollars.toFixed(2)}) passed maxDollarsPerHour (${burst.maxDollarsPerHour})`);
    stopBurst(db, 'cost');
    db.alarm({ key: COST, text: `The burst ${b.id} stopped: its cost in one hour ($${dollars.toFixed(2)}) passed maxDollarsPerHour ($${burst.maxDollarsPerHour}). No Railway cell starts until you start it again: outcome-factory burst start.` });
    await stopAll('cost');
    return;
  }
  // Each cell's health, read once a minute (a starting cell every 30 seconds): a starting cell that is up becomes a slot; one not up
  // in time is dropped; an up cell that went down is never used again, and its run goes back to the queue.
  for (const c of all().filter(c => (c.state === 'starting' || c.state === 'up') && now - (c.checkedAt ?? 0) >= CHECK[c.state])) {
    let h;
    try { h = await api.health(c.id); } catch (e) { if (e.held) throw e; save(db, { ...c, checkedAt: now }); say(`burst cell ${c.id} health not read: ${e.message}`); continue; }
    if (c.state === 'starting') {
      if (h.state === 'up') {
        save(db, { ...c, state: 'up', url: h.url, upAt: now, idleSince: now, checkedAt: now });
        startedUp(db);
        db.kv('sheets:ask', '1'); // the new cell is asked for its own sheet (src/sheets.mjs)
        if (c.ref) db.kvJson(IMAGE, { good: c.ref, bad: json(db, IMAGE, {}).bad === c.ref ? null : json(db, IMAGE, {}).bad });
      } else if (h.state === 'down') {
        const why = `it did not start (${h.status}${h.error ? `: ${h.error}` : ''})`;
        halt(c, why);
        startFailed(db, why);
        // A build that failed on a new ref: new cells keep to the last ref that came up, until the ref moves on.
        const img = json(db, IMAGE, {});
        if (c.ref && img.good && c.ref !== img.good) db.kvJson(IMAGE, { ...img, bad: c.ref });
      } else if (now - c.startedAt >= upMs) halt(c, `not up in ${Math.round(upMs / 60_000)} minutes`);
      else save(db, { ...c, checkedAt: now });
    } else if (h.state !== 'up') {
      const run = runOn.get(c.id);
      if (run) { db.kvDelete(`${PLACE}${run}`); db.kv(`${LOST}${run}`, c.id); runOn.delete(c.id); }
      save(db, { ...c, state: 'dead', run: null, why: `it went down${run ? ` while it held ${run}` : ''}`, tries: 0, nextAt: now });
    } else save(db, { ...c, checkedAt: now });
  }
  // A cell whose job is still open with no run here to wait for it (the run ended while the job ran there) is busy for good: it
  // stops, and its removal ends the job (./cells.mjs cellJob).
  for (const c of all().filter(c => c.state === 'up' && !runOn.has(c.id) && jobLeft(db, c.id, null))) halt(c, 'its run ended while its job still ran there');
  // Which cells run an older commit. older: a newer image is good (a cell came up on it) and a file of the upload differs, so the
  // cell takes no new run. behind: main (the last good commit when main's build failed) differs from it, so it is replaced once idle.
  const same = new Map(), differs = async (a, b) => {
    if (!b || a === b) return false;
    if (!a) return true; // no recorded commit: the cell started before cells recorded one, so it runs an older job service
    if (!same.has(`${a} ${b}`)) same.set(`${a} ${b}`, await api.changed(a, b).catch(() => false));
    return same.get(`${a} ${b}`);
  };
  const img = json(db, IMAGE, {}), latest = await api.head(false).catch(() => null), target = latest && latest === img.bad ? img.good : latest;
  const seen = [];
  for (const c of all().filter(c => c.state === 'up' || c.state === 'starting')) seen.push({ c, older: api.takes ? !api.takes(c.ref, img.good) : await differs(c.ref, img.good), behind: await differs(c.ref, target) });
  // Room for the first cell on a newer version. With every place taken and work always waiting, a cell that ends its job got the next one
  // before it was seen idle, so no cell on the newer version ever started and none counted as older (live, 2026-12-25). So one cell
  // takes no new run: the one already chosen, else a free one.
  if (seen.length && seen.length >= Math.min(burst.maxCells, limitOf(db, cellsKey(), burst.cells)) && seen.every(x => x.behind && !x.older)) {
    (seen.find(x => x.c.older) ?? seen.find(x => !runOn.has(x.c.id)) ?? seen[0]).older = true;
  }
  // The rest follow once a cell came up on the wanted version: a quarter of the cells at a time take no new run. A repository whose work
  // must not be cut (adapters.agent.remoteSlots.railwayOnly: long paid attempts) keeps its cell to the end and is outside that quarter.
  // An audit edits nothing until its end, so a restart would lose all of its work: it keeps its cell to the end too (its own time limit
  // still stops it). Its cell takes no other new run and is replaced once the audit is over.
  const auditOn = c => runOn.has(c.id) && db.run(runOn.get(c.id))?.job === 'audit';
  const uncut = c => {
    if (auditOn(c)) return true;
    const ticket = finish.length && runOn.has(c.id) ? db.run(runOn.get(c.id))?.ticket : null;
    return !!ticket && finish.includes(db.ticket(ticket)?.repo);
  };
  if (target && target === img.good) {
    const old = seen.filter(x => x.behind && !uncut(x.c)), closed = old.filter(x => x.older).length;
    const next = old.filter(x => !x.older).sort((a, b) => !!b.c.older - !!a.c.older || runOn.has(a.c.id) - runOn.has(b.c.id));
    for (const x of next.slice(0, Math.max(0, Math.max(1, Math.floor(seen.length / 4)) - closed))) x.older = true;
  }
  for (const x of seen) if (x.behind && auditOn(x.c)) x.older = true;
  for (const { c, older, behind } of seen) if (!!c.older !== older || !!c.behind !== behind) save(db, { ...c, older, behind });
  // A new version does not wait for work to end: the run on a closed cell is withdrawn as a restart, which saves its
  // edits and leaves its ticket ready. Closed first, so the ticket cannot land on the same version again (live, 2026-12-26: 5 of 12 did
  // when their runs were stopped by hand). Only for published images: with an upload, any commit to those files is a new version.
  if (api.takes) for (const { c, older, behind } of seen) {
    const run = older && behind && runOn.has(c.id) && !uncut(c) ? db.run(runOn.get(c.id)) : null;
    if (run && db.addEvent({ key: `cancel:${run.id}:cell`, source: 'cells', type: 'cancel', ticket: run.ticket, payload: { run: run.id, cause: 'restart' } })) say(`${run.id} starts again: its cell ${c.id} runs version ${c.ref}, and ${target} replaces it`);
  }
  // A place a run keeps on a cell while it waits is as good as a job: the cell is not stopped. An older cell takes no new run, so there a
  // waiting run's place keeps nothing: its work is on its branch and it is placed again (./cells.mjs cellGone). Kept, such cells stood
  // free but unusable for as long as their runs waited, and no new cell could start in their room (live, 2026-12-25: 7 of 20).
  const kept = c => db.kvKeys(PLACE).some(k => db.kv(k) === `burst:${c.id}` && OPEN_RUN.includes(db.run(k.slice(PLACE.length))?.state) && !(c.older && db.run(k.slice(PLACE.length)).state === 'waiting'));
  // Idle cells stop; a cell that holds a run is not idle.
  for (const c of all().filter(c => c.state === 'up')) {
    if (!runOn.has(c.id) && !kept(c) && c.behind) { halt(c, 'main has a newer change to the files it runs'); continue; }
    if (runOn.has(c.id)) { if (c.idleSince !== null || c.run !== runOn.get(c.id)) save(db, { ...c, idleSince: null, run: runOn.get(c.id) }); continue; }
    const since = c.idleSince ?? now;
    if (c.idleSince === null || c.run) save(db, { ...c, idleSince: since, run: null });
    if (now - since >= burst.idleMinutes * 60_000) halt({ ...c, idleSince: since, run: null }, `idle ${burst.idleMinutes} minutes`);
  }
  // On demand: as many cells as tickets wait, within the limit; never more than maxCells alive at once. A limit lowered below the
  // cells alive stops free cells only: running work finishes.
  const limit = Math.min(burst.maxCells, limitOf(db, cellsKey(), burst.cells));
  const live = all().filter(c => c.state === 'up' || c.state === 'starting');
  const free = live.filter(c => !runOn.has(c.id));
  for (const c of free.slice(0, Math.max(0, live.length - limit))) halt(c, 'the cell limit is lower');
  // The stops of this pass go before its starts.
  await sweep(db, api, say);
  const alive = all().length; // a cell stopping or not confirmed gone still counts against maxCells
  // The other cells follow only once a cell came up on the wanted version. With enough cells for the waiting work none was ever asked for,
  // so every cell stayed on the old version (live, 2026-12-26: 12 cells for 30 minutes). So the first one starts without a waiting run.
  const first = !!api.takes && !!target && target !== img.good && seen.some(x => x.behind) && !seen.some(x => x.c.ref === target);
  const asked = Number(db.kv(WANT) ?? 0) - all().filter(c => (c.state === 'up' || c.state === 'starting') && !runOn.has(c.id) && !c.older).length; // an older cell serves no wait
  const want = Math.max(asked, first ? 1 : 0);
  const room = Math.min(limit - all().filter(c => c.state === 'up' || c.state === 'starting').length, burst.maxCells - alive);
  const wait = json(db, FAILS, { nextAt: 0 }).nextAt;
  for (let i = 0; i < Math.min(want, room) && now >= wait; i++) {
    let id, ref = null;
    try {
      // The newest ref, unless its image build failed and an older ref came up: then that one.
      const img = json(db, IMAGE, {});
      ref = await api.head(true);
      if (ref && img.good && ref === img.bad) ref = img.good;
      const noted = before => db.kvJson(PENDING, { before, at: now });
      try { id = await api.start(noted, ref ?? undefined); } catch (e) {
        if (!e.image || !img.good || ref === img.good) throw e;
        say(`burst cell: ${e.message}; the cell uses the last image that started`);
        db.kvJson(IMAGE, { ...img, bad: ref });
        ref = img.good;
        id = await api.start(noted, ref);
      }
    } catch (e) {
      if (e.held) throw e;
      say(`burst cell not started: ${e.message}`);
      db.kv(FAIL, `the last start failed: ${mask(e.message)}`);
      startFailed(db, mask(e.message));
      if (e.cell) {
        db.kvDelete(PENDING);
        halt({ id: e.cell, state: 'starting', url: null, startedAt: now, upAt: null, idleSince: null, run: null }, 'its start failed');
        await sweep(db, api, say);
      }
      break;
    }
    db.kvDelete(PENDING);
    db.kvDelete(FAIL);
    save(db, { id, state: 'starting', url: null, startedAt: now, upAt: null, idleSince: null, run: null, ...(ref && { ref }) });
    cellStarted(db);
    say(`burst cell ${id} starting`);
  }
}
