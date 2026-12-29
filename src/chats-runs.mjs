// `chats check runs` (docs/reference/chats.md): the agent's runs through the live chat. Each run is one record in the key-value store.
// Code, never the agent, decides whether a record is complete, and counts the newest complete runs in a row with no fault on the chat code
// that is released now. Faults go once to the ticket door; a fault an open ticket covers joins it.
export const PLACES = ['chrome', 'webkit', 'mac'];
export const MIN_LOOK_MS = 30 * 60_000; // the free look for other faults lasts at least this long
export const CLEAN_NEEDED = 2; // runs stop after this many clean ones in a row on the same chat code
export const BATCH = 10; // runs before the owner is asked; a yes gives this many more
const RUN = 'chats-run:';
const TICKET = 'chats-runs:ticket:';
const GRANT = 'chats-runs:grant:';
const code = c => `${c?.app ?? ''}+${c?.engine ?? ''}`;

// The record of a run: { id, start, end, code: { app, engine }, cases: [{ case, place, picture }], faults: [{ key, kind, repo, steps, picture }], looked: { from, to } }.
export function saveRun(db, rec) {
  if (!rec?.id) throw new Error('a run has an id');
  db.kvJson(`${RUN}${rec.id}`, rec);
  return rec;
}
export function readRuns(db) {
  return [...db.kvPrefixed(RUN)].map(([, v]) => JSON.parse(v)).sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || (a.id < b.id ? -1 : 1));
}

// Why a record is not complete: a list of reasons, empty when it is. `list` is [{ id, places? }]; a place is chrome, webkit or mac.
export function incomplete(run, list) {
  const why = [];
  if (!Number.isFinite(run.start)) why.push('no start');
  if (!Number.isFinite(run.end)) why.push('no end');
  if (!run.code?.app) why.push('no chat code version in the app');
  if (!run.code?.engine) why.push('no chat code version in the engine');
  const looked = (run.looked?.to ?? NaN) - (run.looked?.from ?? NaN);
  if (!(looked >= MIN_LOOK_MS)) why.push('the free look lasted under 30 minutes');
  for (const f of run.faults ?? []) if (!f.steps || !f.picture) why.push(`fault ${f.key ?? '?'} has no steps or no picture`);
  for (const c of list ?? []) {
    for (const place of c.places?.length ? c.places : PLACES) {
      const hit = (run.cases ?? []).find(r => r.case === c.id && r.place === place);
      if (!hit) why.push(`not reached: ${c.id} ${place}`);
      else if (!hit.picture) why.push(`no picture: ${c.id} ${place}`);
    }
  }
  return why;
}

// { count, why, runs }. `released` is the chat code now: { app, engine }. A run on other code counts nothing and ends the row.
// A run with a fault ends the row, complete or not. An incomplete run with no fault adds nothing and ends nothing.
export function runsCount(db, { list, released }) {
  const runs = readRuns(db).reverse(), why = [];
  let count = 0, streak = true;
  for (const r of runs) {
    const bad = incomplete(r, list), faults = r.faults ?? [];
    if (streak && code(r.code) !== code(released)) { streak = false; why.push(`run ${r.id}: on older chat code`); continue; }
    if (!streak) continue;
    if (faults.length) { streak = false; why.push(...faults.map(f => `run ${r.id}: fault ${f.key}${f.ticket ? ` (${f.ticket})` : ''}`)); continue; }
    if (bad.length) { why.push(...bad.map(b => `run ${r.id}: ${b}`)); continue; }
    count++;
  }
  if (!runs.length) why.push('no run has been recorded');
  return { count, why, runs: runs.length };
}

// What the loop does next: 'done' (two clean on this code), 'ask' (10 runs on this code with no two clean in a row, no yes yet),
// 'wait' (a filed fault is not done and released), or 'start'. `released` as above; `open(ticket)` is true while a ticket is not done.
export function nextRun(db, { list, released, open = () => false }) {
  const mine = readRuns(db).filter(r => code(r.code) === code(released));
  if (runsCount(db, { list, released }).count >= CLEAN_NEEDED) return 'done';
  const limit = BATCH * (1 + Number(db.kv(`${GRANT}${code(released)}`) ?? 0));
  if (mine.length >= limit) return 'ask';
  if (mine.some(r => (r.faults ?? []).some(f => f.ticket && open(f.ticket)))) return 'wait';
  return 'start';
}
export const grantMore = (db, released) => db.kv(`${GRANT}${code(released)}`, String(Number(db.kv(`${GRANT}${code(released)}`) ?? 0) + 1));

// Each fault goes once to the ticket door, in the repository that holds it, with its steps and picture and the order to write the failing
// test first and add the case to the list. deps: { file(plan) => id, covering(fault) => id | null (an open ticket that covers it), outcome, line }.
// The ticket is named in the record. A fault already filed is not filed again.
export async function fileFaults(db, deps) {
  const filed = [];
  for (const run of readRuns(db)) {
    let changed = false;
    for (const f of run.faults ?? []) {
      if (f.ticket) continue;
      const key = `${f.repo}:${f.key}`;
      let id = db.kv(`${TICKET}${key}`) || deps.covering?.(f) || null;
      if (!id) {
        const body = [`The agent found a fault in the live chat (run ${run.id}).`, '', `Kind: ${f.kind ?? 'fault'}. Place: ${f.place ?? 'unknown'}.`, '', 'Steps that repeat it:', f.steps, '', `Picture: ${f.picture}`, '',
          'Write the failing test first, see it fail, then fix the cause. Add the case to the list of chat cases.'].join('\n');
        id = await deps.file({ key: `run-${f.key}`.slice(0, 80), into: deps.outcome, tickets: [{ key: 'fix', title: `Fix a fault found in the chat: ${f.key}`.slice(0, 120), repo: f.repo, line: deps.line ?? 1, body, done: ['The steps no longer show the fault, with a test that fails without the change and a case added to the list.'] }] });
        if (id) filed.push(id);
      }
      if (id) { db.kv(`${TICKET}${key}`, id); f.ticket = id; changed = true; }
    }
    if (changed) saveRun(db, run);
  }
  return filed;
}
