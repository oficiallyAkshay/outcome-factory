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
// A stop asks Railway to remove the instance, then reads the project to confirm it is gone; one that is not gone raises one alarm and
// is asked again on each tick. The owner's off switch (`outcome-factory burst stop`, POST /api/burst/stop) is stopNow: it closes
// the burst and stops every cell at once, a busy one too, and no burst opens until the owner starts it again. The token is read from the vault (src/secrets.mjs) and masked in every
// text that leaves.
// Railway's live answers (read 2026-12-22): serviceDuplicate answers with the template's own id, and the copy shows in the project
// a few seconds later, with no address and, when the template was deployed by an upload, no code. So a start reads the project
// before and after the duplicate and takes the new service, gives it an address, and uploads the code (`upload`). The template
// service is never a cell and is never deleted.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardedReader, mask } from '../../src/secrets.mjs';
import { runTree } from '../exec.mjs';
import { openBurst, closeBurst, stopBurst, cellStarted, CELL, WANT, LOST, JOB, COST } from '../../src/burst.mjs';
import { burstCells, limitOf, jobLeft } from './cells.mjs';
import { PLACE } from './remote.mjs';

export const API = 'https://backboard.railway.com/graphql/v2';
const SPEND = 'burst:spend:'; // burst:spend:<burst id> = { ms, at, from, hourMs }: the cell-time the burst ran so far, and in the hour that began at `from`
const HOUR = 3_600_000;
const LEAK = 'burst:leak:'; // the alarm key of a cell Railway did not confirm gone
const UP = new Set(['SUCCESS']);
const STARTING = new Set(['BUILDING', 'DEPLOYING', 'INITIALIZING', 'QUEUED', 'WAITING', 'NEEDS_APPROVAL']);

const Q = {
  start: 'mutation cellStart($environment: String!, $service: String!) { serviceDuplicate(environmentId: $environment, serviceId: $service) { id } }',
  health: 'query cellHealth($environment: String!, $id: String!) { deployments(first: 1, input: { environmentId: $environment, serviceId: $id }) { edges { node { status staticUrl } } } }',
  domain: 'mutation cellDomain($environment: String!, $id: String!) { serviceDomainCreate(input: { environmentId: $environment, serviceId: $id }) { domain } }',
  stop: 'mutation cellStop($environment: String!, $id: String!) { serviceDelete(id: $id, environmentId: $environment) }',
  list: 'query cellList($project: String!) { project(id: $project) { services { edges { node { id } } } } }',
};

// The GraphQL calls. token(): the token, read when first needed. Every error is masked before it leaves. upload: { repo, ref, paths,
// cli }: the code of a cell, the paths of that git repository at ref, sent to each copy with `railway up`. wait, tries: how often a
// start reads the project for the copy.
// A 429 holds every call until Railway's Retry-After (seconds), else its X-RateLimit-Reset, else a minute: a call in that time
// throws at once and reaches no network, as Railway's API page asks (read 2026-12-22: 1000 calls an hour on Hobby).
export function railwayApi({ api = API, project, environment, service, token, fetch = globalThis.fetch, upload, run = runTree, wait = 2000, tries = 30, now = Date.now }) {
  let heldUntil = 0;
  const ask = async (query, variables) => {
    if (now() < heldUntil) throw new Error(`Railway asked to wait until ${new Date(heldUntil).toISOString()} (too many calls): no call made`);
    const t = await token();
    let res, body;
    try {
      res = await fetch(api, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30_000) });
      body = await res.json().catch(() => ({}));
    } catch (e) { throw new Error(mask(`Railway did not answer: ${e.message ?? e}`).replaceAll(t, '[secret]')); }
    if (res.status === 429) heldUntil = now() + holdMs(res.headers, now());
    if (!res.ok || body.errors?.length) throw new Error(mask(`Railway refused the call (${res.status}): ${body.errors?.[0]?.message ?? res.statusText}`).replaceAll(t, '[secret]'));
    return body.data ?? {};
  };
  const ids = async () => new Set(((await ask(Q.list, { project })).project?.services?.edges ?? []).map(e => e.node?.id));
  const send = async id => {
    const t = await token(), dir = mkdtempSync(join(tmpdir(), 'of-cell-'));
    try {
      await run('git', ['-C', upload.repo, 'archive', '-o', join(dir, 'cell.tar'), upload.ref ?? 'origin/main', '--', ...upload.paths], { timeout: 120_000 });
      await run('tar', ['-xf', 'cell.tar'], { cwd: dir, timeout: 120_000 });
      rmSync(join(dir, 'cell.tar'), { force: true });
      await run(upload.cli ?? 'railway', ['up', '--detach', '--project', project, '--environment', environment, '--service', id], { cwd: dir, env: { RAILWAY_API_TOKEN: t }, timeout: 300_000 });
    } catch (e) { throw new Error(mask(`the code did not reach the cell: ${e.message ?? e}`).replaceAll(t, '[secret]')); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  return {
    template: service,
    heldUntil: () => heldUntil,
    // The new service in the project, never the template. A copy with no address or code is removed by the caller (e.cell).
    start: async () => {
      const before = await ids();
      await ask(Q.start, { environment, service });
      let id = null;
      for (let i = 0; i < tries && !id; i++) {
        id = [...await ids()].find(x => x && x !== service && !before.has(x)) ?? null;
        if (!id) await new Promise(r => setTimeout(r, wait));
      }
      if (!id) throw new Error(`Railway made no copy of the service in ${Math.round(tries * wait / 1000)} seconds`);
      try {
        await ask(Q.domain, { environment, id });
        if (upload) await send(id);
      } catch (e) { throw Object.assign(e, { cell: id }); }
      return id;
    },
    // 'up' with its address, 'starting', or 'down'.
    health: async id => {
      const n = (await ask(Q.health, { environment, id })).deployments?.edges?.[0]?.node;
      if (!n) return { state: 'starting' };
      // An instance with no address yet cannot take a job: it is still starting.
      return UP.has(n.status) && n.staticUrl ? { state: 'up', url: /^https?:\/\//.test(n.staticUrl) ? n.staticUrl : `https://${n.staticUrl}` } : STARTING.has(n.status) || UP.has(n.status) ? { state: 'starting' } : { state: 'down', status: n.status };
    },
    stop: id => ask(Q.stop, { environment, id }),
    gone: async id => !(await ask(Q.list, { project })).project?.services?.edges?.some(e => e.node?.id === id),
  };
}

// How long a 429 holds the calls: Retry-After in seconds, else X-RateLimit-Reset (a time, or seconds since 1970), else a minute; at
// most an hour, Railway's window.
function holdMs(headers, at) {
  const after = Number(headers.get('retry-after'));
  if (after > 0) return Math.min(after * 1000, HOUR);
  const reset = headers.get('x-ratelimit-reset'), when = /^\d+$/.test(reset ?? '') ? Number(reset) * 1000 : Date.parse(reset ?? '');
  return when > at ? Math.min(when - at, HOUR) : 60_000;
}

// The provider the controller calls on each tick. settings: the burst.railway block (src/burst.mjs railwayOf); vaults:
// adapters.agent.secretVaults; reader: how a vault item is read (src/secrets.mjs opReader). paceMs: the least time between two ticks
// that call Railway; the engine ticks about every two seconds, and one health read a cell each tick passed Railway's hourly limit
// (src/engine.mjs sets it). A tick while Railway holds the calls (a 429) is skipped, with one log line.
export function railwayCells({ settings, vaults = [], reader, fetch, run, wait, tries, now, paceMs = 0, log = () => {} }) {
  let held = null, last = -Infinity, told = 0;
  const read = guardedReader([{ env: 'RAILWAY_TOKEN', ...settings.token }], vaults, reader);
  const token = async () => (held ??= await read(settings.token));
  const api = railwayApi({ ...settings, token, fetch, run, wait, tries, now });
  const say = t => log(mask(t));
  const tick = async (db, burst) => {
    const until = api.heldUntil();
    if (until > (now ?? Date.now)()) { if (told !== until) { told = until; say(`Railway asked to wait until ${new Date(until).toISOString()} (too many calls): no burst cell call until then`); } return; }
    if (db.now() - last < paceMs) return;
    last = db.now();
    return cellTick(db, burst, { api, say, upMs: (settings.upMinutes ?? 10) * 60_000 });
  };
  return { api, paceMs, tick, stopNow: (db, why) => stopNow(db, { api, say }, why) };
}

const save = (db, c) => db.kv(`${CELL}${c.id}`, JSON.stringify(c));

// Asks Railway to remove the cell, then reads that it is gone. Gone: its record goes. Not gone: one alarm, and the next tick asks again.
async function stop(db, api, c, why, say) {
  if (c.id === api.template) { // never delete the template service: a record that names it is only dropped
    db.kvDelete(`${CELL}${c.id}`);
    say(`burst cell record ${c.id} named the template service: dropped, the service is kept`);
    return true;
  }
  save(db, { ...c, state: c.state === 'dead' ? 'dead' : 'stopping', why });
  try { await api.stop(c.id); } catch (e) { say(`burst cell ${c.id} stop: ${e.message}`); }
  let gone = false;
  try { gone = await api.gone(c.id); } catch (e) { say(`burst cell ${c.id} not read after its stop: ${e.message}`); }
  if (gone) {
    db.kvDelete(`${CELL}${c.id}`);
    db.kvDelete(`${JOB}${c.id}`);
    if (db.alarms().some(a => a.key === `${LEAK}${c.id}`)) db.clearAlarm(`${LEAK}${c.id}`);
    say(`burst cell ${c.id} stopped (${why})`);
    return true;
  }
  save(db, { ...c, state: 'leaked', why });
  if (!db.alarms().some(a => a.key === `${LEAK}${c.id}`)) db.alarm({ key: `${LEAK}${c.id}`, text: `Railway did not confirm that the burst cell ${c.id} is gone after its stop (${why}). It may still cost money: the engine asks again on each tick; check the Railway project.` });
  return false;
}

// The runs that hold a burst cell now: cell id -> run id.
const runsOn = db => new Map(db.runsIn('running').map(r => [String(db.kv(`${PLACE}${r.id}`)), r.id]).filter(([at]) => at.startsWith('burst:')).map(([at, id]) => [at.slice('burst:'.length), id]));

// The owner's off switch: the open burst closes and every cell stops now, each stop confirmed with Railway. A run a cell held goes
// back to the queue (src/place.mjs farLost). Returns { closed, cells: [{ id, gone }] }; a cell not confirmed gone has its alarm, and
// the tick asks again. No burst opens until the owner starts it again (src/burst.mjs startBurst).
export async function stopNow(db, { api, say = () => {} }, why = 'by hand') {
  const closed = stopBurst(db, why), held = runsOn(db), cells = [];
  for (const c of burstCells(db)) {
    const run = held.get(c.id);
    if (run) { db.kvDelete(`${PLACE}${run}`); db.kv(`${LOST}${run}`, c.id); }
    cells.push({ id: c.id, gone: await stop(db, api, run ? { ...c, run: null } : c, why, say) });
  }
  return { closed, cells };
}

export async function cellTick(db, burst, { api, say = () => {}, upMs = 10 * 60_000 }) {
  if (!burst) return;
  const b = openBurst(db), now = db.now();
  const runOn = runsOn(db);
  const all = () => burstCells(db);
  const halt = (c, why) => stop(db, api, c, why, say);
  // A cell that was told to stop and is not gone yet is asked again. A record that names the template is dropped at once, whatever
  // its state: an up one would take a run onto the template service and count its cost.
  for (const c of all().filter(c => c.id === api.template || c.state === 'stopping' || c.state === 'leaked' || c.state === 'dead')) await halt(c, c.why ?? 'stopped');
  const stopAll = async why => { for (const c of all()) await stop(db, api, c, why, say); };
  if (!b) return stopAll('the burst is closed');
  // The running cost: the cell-time of the cells that are starting or up, added on each tick, for the whole burst (ms) and for
  // the hour that runs now (hourMs). A new hour starts from $0: the cap is dollars in one hour, not dollars in the whole burst.
  const spendKey = `${SPEND}${b.id}`, spend = JSON.parse(db.kv(spendKey) ?? `{"ms":0,"at":${now}}`);
  const added = Math.max(0, now - spend.at) * all().filter(c => c.state === 'up' || c.state === 'starting').length;
  if (spend.from === undefined || now - spend.from >= HOUR) { spend.from = now; spend.hourMs = 0; }
  else spend.hourMs += added;
  spend.ms += added;
  spend.at = now;
  db.kv(spendKey, JSON.stringify(spend));
  const dollars = spend.hourMs / HOUR * burst.dollarsPerCellHour;
  if (now >= burst.endsAt) { await stopAll('endsAt'); closeBurst(db, 'endsAt'); return; }
  if (dollars > burst.maxDollarsPerHour) {
    say(`burst ${b.id} stops: its cost this hour (${dollars.toFixed(2)}) passed maxDollarsPerHour (${burst.maxDollarsPerHour})`);
    await stopAll('cost'); stopBurst(db, 'cost');
    db.alarm({ key: COST, text: `The burst ${b.id} stopped: its cost in one hour ($${dollars.toFixed(2)}) passed maxDollarsPerHour ($${burst.maxDollarsPerHour}). No Railway cell starts until you start it again: outcome-factory burst start.` });
    return;
  }
  // Each cell's health: a starting cell that is up becomes a slot; one not up in time is dropped; an up cell that went down is
  // never used again, and its run goes back to the queue.
  for (const c of all().filter(c => c.state === 'starting' || c.state === 'up')) {
    let h;
    try { h = await api.health(c.id); } catch (e) { say(`burst cell ${c.id} health not read: ${e.message}`); continue; }
    if (c.state === 'starting') {
      if (h.state === 'up') save(db, { ...c, state: 'up', url: h.url, upAt: now, idleSince: now });
      else if (h.state === 'down' || now - c.startedAt >= upMs) await halt(c, h.state === 'down' ? `it did not start (${h.status})` : `not up in ${Math.round(upMs / 60_000)} minutes`);
    } else if (h.state !== 'up') {
      const run = runOn.get(c.id);
      if (run) { db.kvDelete(`${PLACE}${run}`); db.kv(`${LOST}${run}`, c.id); runOn.delete(c.id); }
      save(db, { ...c, state: 'dead', run: null });
      await halt({ ...c, state: 'dead' }, `it went down${run ? ` while it held ${run}` : ''}`);
    }
  }
  // A cell whose job is still open with no run here to wait for it (the run ended while the job ran there) is busy for good: it
  // stops, and its removal ends the job (./cells.mjs cellJob).
  for (const c of all().filter(c => c.state === 'up' && !runOn.has(c.id) && jobLeft(db, c.id, null))) await halt({ ...c, state: 'dead' }, 'its run ended while its job still ran there');
  // Idle cells stop; a cell that holds a run is not idle.
  for (const c of all().filter(c => c.state === 'up')) {
    if (runOn.has(c.id)) { if (c.idleSince !== null || c.run !== runOn.get(c.id)) save(db, { ...c, idleSince: null, run: runOn.get(c.id) }); continue; }
    const since = c.idleSince ?? now;
    if (c.idleSince === null || c.run) save(db, { ...c, idleSince: since, run: null });
    if (now - since >= burst.idleMinutes * 60_000) await halt(c, `idle ${burst.idleMinutes} minutes`);
  }
  // On demand: as many cells as tickets wait, within the limit; never more than maxCells alive at once. A limit lowered below the
  // cells alive stops free cells only: running work finishes.
  const limit = Math.min(burst.maxCells, limitOf(db, 'burst', burst.cells));
  const live = all().filter(c => c.state === 'up' || c.state === 'starting');
  const free = live.filter(c => !runOn.has(c.id));
  for (const c of free.slice(0, Math.max(0, live.length - limit))) await halt(c, 'the cell limit is lower');
  const alive = all().length; // a cell stopping or not confirmed gone still counts against maxCells
  const want = Number(db.kv(WANT) ?? 0) - all().filter(c => (c.state === 'up' || c.state === 'starting') && !runOn.has(c.id)).length;
  const room = Math.min(limit - all().filter(c => c.state === 'up' || c.state === 'starting').length, burst.maxCells - alive);
  for (let i = 0; i < Math.min(want, room); i++) {
    let id;
    try { id = await api.start(); } catch (e) {
      say(`burst cell not started: ${e.message}`);
      if (e.cell) await halt({ id: e.cell, state: 'starting', url: null, startedAt: now, upAt: null, idleSince: null, run: null }, 'its start failed');
      break;
    }
    save(db, { id, state: 'starting', url: null, startedAt: now, upAt: null, idleSince: null, run: null });
    cellStarted(db);
    say(`burst cell ${id} starting`);
  }
}
