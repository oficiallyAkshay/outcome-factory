// `chats check runs` (docs/reference/chats.md): the agent's runs through the live chat. Each run is one record in the key-value store.
// Code, never the agent, decides whether a record is complete, and counts the newest complete runs in a row with no fault on the chat code
// that is released now. Faults go once to the ticket door; a fault an open ticket covers joins it.
import { ask as askOwner } from './questions.mjs';
import { fileFiling } from './filing-door.mjs';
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

// The brief of one run. The agent works on the released app and saves nothing itself: it ends with one line `RUN: {json}`, the record below.
export function runBrief({ list, released, id }) {
  return [`You test the live chat of the released app (chat code ${code(released)}). Run id: ${id}.`,
    'Use the app in Chrome, in WebKit and in the Mac app, on a test proof and a test question that are in no list of the owner. Send every session with "session": "run" so the presses are stored as test presses.',
    'Walk every case below in every place named, and keep a picture of each. Then look for other faults for at least 30 minutes: odd order, fast presses, long text, narrow windows, two windows, a slow engine and stray keys.',
    'A case that stops, restarts or breaks the engine, or forces a failed reply, runs only against a second engine of the released version with its own empty board. Never stop or restart the live engine and never change anything of the owner.',
    `Cases: ${JSON.stringify(list)}`,
    'End with one line: RUN: {"start":<ms>,"end":<ms>,"code":{"app":"<version in the app>","engine":"<version in the engine>"},"cases":[{"case":"<id>","place":"<place>","picture":"<path>"}],"faults":[{"key":"<words-joined>","kind":"<kind>","repo":"<repository that holds it>","place":"<place>","steps":"<steps that repeat it>","picture":"<path>"}],"looked":{"from":<ms>,"to":<ms>}}'].join('\n');
}
export function parseRun(text, id) {
  const m = /^RUN:\s*(\{.*\})\s*$/m.exec(String(text ?? ''));
  if (!m) return null;
  try { return { ...JSON.parse(m[1]), id }; } catch { return null; }
}

// One turn of the loop. deps: { list, released, open(ticket), start(brief) => text, file, covering, outcome, line, ask(text) => { ticket, round }, answer(ask) => text|null, log }.
// Returns 'done' | 'ask' | 'wait' | 'started' | 'failed'. Faults are filed first; a yes to the question gives 10 more runs.
export async function runsStep(db, deps) {
  const { list, released } = deps;
  await fileFaults(db, deps);
  const pending = db.kvJson(`${GRANT}ask:${code(released)}`);
  if (pending) {
    const a = deps.answer?.(pending);
    if (a === null || a === undefined) return 'ask';
    db.kv(`${GRANT}ask:${code(released)}`, '');
    if (/^yes/i.test(String(a))) grantMore(db, released);
  }
  const next = nextRun(db, { list, released, open: deps.open });
  if (next === 'ask') {
    const r = deps.ask?.(`The agent ran 10 times through the live chat and has no two clean runs in a row. Run 10 more?`);
    if (r) db.kvJson(`${GRANT}ask:${code(released)}`, r);
    return 'ask';
  }
  if (next !== 'start') return next;
  const id = `r${Date.now()}`;
  let text = '';
  try { text = await deps.start(runBrief({ list, released, id })); } catch (e) { deps.log?.(`chat runs: the run failed: ${e.message}`); return 'failed'; }
  const rec = parseRun(text, id);
  if (!rec) { deps.log?.('chat runs: the agent gave no record'); return 'failed'; }
  saveRun(db, rec);
  await fileFaults(db, deps);
  return 'started';
}

// The engine's job: off until chat.runs.outcome, chat.runs.list and chat.runs.released are set.
export async function runsJob(b) {
  const chat = b.cfg.chat ?? {}, c = chat.runs ?? {}, agent = b.adapters.agent;
  if (!c.outcome || !Array.isArray(c.list) || !c.list.length || !c.released?.app || !c.released?.engine || !agent?.complete) return null;
  const repos = b.cfg.adapters?.repos ?? {};
  const repo = c.repo ?? Object.keys(repos).find(k => /\/outcome-factory$/.test(repos[k].github)) ?? Object.keys(repos)[0];
  return runsStep(b.db, {
    list: c.list, released: c.released, outcome: c.outcome, line: c.line ?? 1,
    open: id => { const t = b.db.ticket(id); return !!t && t.stage !== 'done'; },
    covering: f => { const t = b.db.tickets().find(x => x.stage !== 'done' && String(x.title ?? '').includes(f.key)); return t?.id ?? null; },
    file: async plan => { const r = await fileFiling(b.db, b.adapters, plan.tickets ? { ...plan, tickets: plan.tickets.map(t => ({ ...t, repo: t.repo ?? repo })) } : plan); return r.receipt?.rows?.find(x => x.row === 'ticket')?.id ?? null; },
    start: brief => agent.complete(brief, {}),
    ask: text => { const round = askOwner(b.db, c.outcome, { text, choices: ['Yes, run 10 more', 'No, stop here'], suggestion: 'No, stop here', evidence: ['chats check runs'], need: { kind: 'ticket' } }); return typeof round === 'number' || typeof round === 'string' ? { ticket: c.outcome, round } : null; },
    answer: p => b.db.entries(p.ticket, 'answer').find(x => x.round === p.round)?.body?.choice ?? null,
    log: m => console.error(m),
  });
}
