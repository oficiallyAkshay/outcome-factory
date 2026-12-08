// Cutover is measured, not declared. A lane runs plan-only (the shadow: it records each pick and writes nothing
// outside) beside the worker it replaces; the comparer reads the engine's records and the incumbent's results file and
// gives each side's gates: owner stops per 100 done, median time to merge, failures by kind. A lane goes live only
// when its gates are at least as good as the incumbent's over at least minDone done tickets on each side.
//
// The incumbent's file has one JSON object per line: { ticket, outcome: done|stopped|failed, kind?, stops?, opened, merged? }.
// opened is when the worker took the ticket, merged when its work merged (ISO time or milliseconds).
// Only tickets the engine placed in the lane (a plan-only pick or a run there) count, so both sides see the same tickets.
import { readFileSync, existsSync } from 'node:fs';

export const MIN_DONE = 20;

const time = v => (typeof v === 'number' ? v : v ? Date.parse(v) : null);

// One row per ticket with a run in the lane started at or after since. A ticket still running is not counted yet.
export function engineResults(db, lane, since = 0) {
  const runs = db.raw.prepare(`SELECT id, ticket, state, started, ended FROM runs WHERE lane=? AND started >= ? ORDER BY started, rowid`).all(lane, since);
  const by = Map.groupBy(runs, r => r.ticket);
  const stops = db.raw.prepare(`SELECT count(*) n FROM entries WHERE ticket=? AND kind='question' AND at >= ?`);
  const failedKind = db.raw.prepare(`SELECT json_extract(output,'$.kind') kind FROM steps WHERE run=? AND state='failed'`);
  return [...by].flatMap(([ticket, rs]) => {
    const done = rs.find(r => r.state === 'done'), last = rs.at(-1);
    const outcome = done ? 'done' : last.state === 'failed' ? 'failed' : ['cancelled', 'superseded'].includes(last.state) ? 'stopped' : null;
    if (!outcome) return [];
    return [{ ticket, outcome, kind: outcome === 'failed' ? failedKind.get(last.id)?.kind ?? 'fatal' : null,
      stops: stops.get(ticket, since).n, opened: rs[0].started, merged: done?.ended ?? null }];
  });
}

// The incumbent's rows for the tickets the engine placed in the lane, opened at or after since.
export function incumbentResults(db, lane, file, since = 0) {
  if (!file || !existsSync(file)) return [];
  const placed = new Set(db.raw.prepare(`SELECT ticket FROM entries WHERE kind='plan' AND json_extract(body,'$.lane')=?
    UNION SELECT ticket FROM runs WHERE lane=?`).all(lane, lane).map(r => r.ticket));
  return readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l))
    .filter(r => placed.has(r.ticket) && (time(r.opened) ?? 0) >= since);
}

export function gates(rows) {
  const done = rows.filter(r => r.outcome === 'done');
  const waits = done.filter(r => r.merged != null && r.opened != null).map(r => time(r.merged) - time(r.opened)).sort((a, b) => a - b);
  const mid = waits.length >> 1;
  const failures = {};
  for (const r of rows) if (r.outcome === 'failed') failures[r.kind ?? 'fatal'] = (failures[r.kind ?? 'fatal'] ?? 0) + 1;
  return {
    done: done.length,
    stopped: rows.filter(r => r.outcome === 'stopped').length,
    stopsPer100Done: done.length ? Math.round(rows.reduce((n, r) => n + (r.stops ?? 0), 0) * 10000 / done.length) / 100 : null,
    medianMergeMs: waits.length ? (waits.length % 2 ? waits[mid] : (waits[mid - 1] + waits[mid]) / 2) : null,
    failures,
  };
}

// Each side's gates, and whether the engine's are at least as good: { engine, incumbent, minDone, ok, why }.
export function compareLane(db, lane, { incumbent, minDone = MIN_DONE, since = 0 } = {}) {
  const e = gates(engineResults(db, lane, since)), i = gates(incumbentResults(db, lane, incumbent, since));
  const why = [];
  if (e.done < minDone) why.push(`the engine has ${e.done} done, needs ${minDone}`);
  if (i.done < minDone) why.push(`the incumbent has ${i.done} done, needs ${minDone}`);
  if (!why.length) {
    if (e.stopsPer100Done > i.stopsPer100Done) why.push(`owner stops per 100 done: ${e.stopsPer100Done} against ${i.stopsPer100Done}`);
    if ((e.medianMergeMs ?? Infinity) > (i.medianMergeMs ?? Infinity)) why.push(`median time to merge: ${e.medianMergeMs} ms against ${i.medianMergeMs} ms`);
    for (const k of new Set([...Object.keys(e.failures), ...Object.keys(i.failures)]))
      if ((e.failures[k] ?? 0) / e.done > (i.failures[k] ?? 0) / i.done) why.push(`${k} failures: ${e.failures[k] ?? 0} in ${e.done} done against ${i.failures[k] ?? 0} in ${i.done}`);
  }
  return { lane, engine: e, incumbent: i, minDone, ok: !why.length, why };
}

// The one door a lane goes live through (the API route and the config reload both call it). Going live from another
// mode needs the gate met; force: true is an explicit override. Every decision is recorded, with the measured numbers,
// as a 'cutover' entry under the ticket id lane:<id>. Returns { ok, forced, gate }.
export function decideLaneMode(db, lane, mode, { cutover = {}, force = false, by = 'api' } = {}) {
  if (mode !== 'live' || (lane.mode ?? 'live') === 'live') return { ok: true, forced: false, gate: null };
  const gate = compareLane(db, lane.id, cutover);
  const forced = !gate.ok && force === true;
  const ok = gate.ok || forced;
  db.addEntry({ ticket: `lane:${lane.id}`, kind: 'cutover', key: `cutover:${lane.id}:${db.now()}:${by}:${ok ? 'live' : 'held'}`,
    body: { lane: lane.id, from: lane.mode ?? 'live', to: 'live', by, decision: forced ? 'forced' : ok ? 'live' : 'held', ok: gate.ok, why: gate.why, engine: gate.engine, incumbent: gate.incumbent, minDone: gate.minDone } });
  return { ok, forced, gate };
}

// A reloaded config: a lane or pool that the file turns live from another mode stays in its old mode unless the gate
// is met. A lane new to the engine, or one that was live already, is left as the file says.
export function guardReload(db, prev, next, cutover = next.cutover ?? {}) {
  const was = new Map([...(prev.lanes ?? []), ...(prev.pools ?? [])].map(l => [l.id, l.mode ?? 'live']));
  const hold = l => {
    if (!was.has(l.id) || was.get(l.id) === 'live' || (l.mode ?? 'live') !== 'live') return l;
    // The API wrote this change a moment ago and has decided it (met or forced): the reload brings the same.
    const last = db.entries(`lane:${l.id}`, 'cutover').at(-1), b = last?.body;
    if ((b?.by === 'api' || b?.by === 'cli') && b.decision !== 'held' && db.now() - last.at < 30_000) return l;
    return decideLaneMode(db, { id: l.id, mode: was.get(l.id) }, 'live', { cutover, by: 'config' }).ok ? l : { ...l, mode: was.get(l.id) };
  };
  return { ...next, lanes: (next.lanes ?? []).map(hold), pools: (next.pools ?? []).map(hold) };
}

// At boot there is no previous in-memory config, so the record stands in for it: a lane or pool that is live in the file
// but whose last cutover entry is a 'held' decision was never let through (the file was edited, or the lane command ran
// before the gate existed). The gate is run again; unless it is met, the lane boots in the mode the held entry came from.
export function guardBoot(db, cfg, cutover = cfg.cutover ?? {}) {
  const hold = l => {
    const b = db.entries(`lane:${l.id}`, 'cutover').at(-1)?.body;
    if ((l.mode ?? 'live') !== 'live' || b?.decision !== 'held') return l;
    const from = b.from ?? 'plan-only';
    return decideLaneMode(db, { id: l.id, mode: from }, 'live', { cutover, by: 'boot' }).ok ? l : { ...l, mode: from };
  };
  return { ...cfg, lanes: (cfg.lanes ?? []).map(hold), pools: (cfg.pools ?? []).map(hold) };
}

const hours = ms => (ms == null ? '-' : (ms / 3600_000).toFixed(1));

export function formatCompare(c) {
  const row = (name, a, b) => `  ${name.padEnd(26)} ${String(a ?? '-').padStart(10)} ${String(b ?? '-').padStart(10)}`;
  const kinds = [...new Set([...Object.keys(c.engine.failures), ...Object.keys(c.incumbent.failures)])].sort();
  return [`lane ${c.lane}`, row('', 'engine', 'incumbent'), row('done', c.engine.done, c.incumbent.done), row('stopped', c.engine.stopped, c.incumbent.stopped),
    row('owner stops per 100 done', c.engine.stopsPer100Done, c.incumbent.stopsPer100Done),
    row('median hours to merge', hours(c.engine.medianMergeMs), hours(c.incumbent.medianMergeMs)),
    ...kinds.map(k => row(`failed: ${k}`, c.engine.failures[k] ?? 0, c.incumbent.failures[k] ?? 0)),
    `  gate: ${c.ok ? 'met' : `not met: ${c.why.join('; ')}`}`].join('\n');
}
