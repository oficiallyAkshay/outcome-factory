// What each proof line that is not met waits on. For every open outcome, each Done-when line with a proof that is not met gets a short
// list of rows: the real things it waits for (a scheduled run that brings its data, an open ticket, another outcome's line, a release),
// each with a time when one is known. The page shows them under the line as "Waiting on" (GET /api/waiting).
//
// One run of the job `waiting` asks for one outcome: a code step gathers the facts of its lines (facts), an agent step on the cheapest
// model that passes reads them and the outcome's repository and names the rows (ask), and a code step checks and keeps the answer (save).
// It is a side job (src/job-kinds.json): it holds no slot, so it starts even while tickets wait for a place, at most MAX_RUNS at once.
// It reads and changes nothing else, so it runs for a work stream that is off too: its lines say the stream is off above their waits.
//
// The rules:
//   - An outcome is asked again only when its facts change (the failing items, its open tickets and their stages, how the last read
//     went), when a time an answer named has passed, or when a ticket it named is closed; with nothing changed, every STALE_MS. Never
//     more than once each AGAIN_MS for one outcome, a failed run included.
//   - A row must link to something real: a ticket of the facts, a file of the outcome's repository that is there, or a GitHub address.
//     A row with neither is thrown away.
//   - A clock time is worked out here from the schedule the file declares (nextRun), never taken from the model; an estimate the model
//     gives for a job with no fixed clock is kept only when it is still ahead, and is shown as approximate.
//   - A ticket that itself waits for the outcome is never given to the model: naming it would show a loop that nothing can end.
//   - A line with no row says why by code: the outcome is held by a stop sign, its source counts what is still to come, or the outcome
//     only watches and its next look has a time.
// The answers are kept in the store (kv `waiting:ans:<outcome>`), so a restart asks nothing again.
import { existsSync } from 'node:fs';
import { resolve, sep, join } from 'node:path';
import { openOutcomes } from './proof-check.mjs';
import { sourceText } from './proof-typed.mjs';
import { CLOSED_STAGE } from './stage.mjs';
import { nextReview } from './gap-lines.mjs';

export const WAITING_JOB = 'waiting';
export const WAITING_INDEX = 'index/waiting.md';
export const WAITING_SENDS = 1; // send-backs of an answer the engine cannot read
export const WAITING_RUNBOOK = { id: WAITING_JOB, description: 'Name what each proof line of an outcome that is not met waits on, with a time when one is known.',
  steps: [
    { id: 'facts', label: 'Reading the lines that are not met', kind: 'code', run: 'waiting.facts' },
    { id: 'ask', label: 'Finding what each line waits on', kind: 'agent', index: WAITING_INDEX, purpose: 'check', maxTurns: 30, retries: 1 },
    { id: 'save', label: 'Keeping the answer', kind: 'code', run: 'waiting.save', onFail: 'ask', maxRedo: WAITING_SENDS }] };

export const AGAIN_MS = 30 * 60_000, STALE_MS = 6 * 3_600_000, PASS_MS = 5 * 60_000, MAX_RUNS = 2;
const ANS = 'waiting:ans:', TRIED = 'waiting:tried:', OFF = 'waiting:off:';
const offText = name => `The ${name} work stream is off, so nothing starts`;
const saysOff = r => / work stream is off, so nothing starts$/.test(r?.what ?? ''); // said by the view from what is off now, never kept
// A ticket's stage as the page's cell letter.
export const STATE = { done: 'd', running: 'r', waiting: 'q', stopped: 'x', ready: 'n', new: 'n' };
const OPEN_WORK = new Set(['running', 'waiting', 'ready']);
const iso = ms => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const closed = t => !t || CLOSED_STAGE.includes(t.stage);
const cut = (s, n) => (s == null ? null : String(s).slice(0, n));

// Every open ticket that must end before ticket `id` can start: its blockers and those of each outcome above it, with the open children
// of each and all that those need in turn.
export function needsOf(id, byId, kids, seen = new Set()) {
  for (let t = byId.get(id), up = new Set(); t && !up.has(t.id); up.add(t.id), t = byId.get(t.parent)) for (const b of t.blockers ?? []) {
    if (seen.has(b) || closed(byId.get(b))) continue;
    seen.add(b); needsOf(b, byId, kids, seen);
    for (const k of kids.get(b) ?? []) if (!seen.has(k) && !closed(byId.get(k))) { seen.add(k); needsOf(k, byId, kids, seen); }
  }
  return seen;
}

// The facts of each open outcome's lines that are not met and have a proof: Map outcome -> { outcome, repo, lane, lines: [fact] }.
// only: the outcomes to read (ids), or all. pause: awaited between outcomes, so a large board never holds the engine's thread long.
export async function waitingFacts(db, { only = null, parentJob = 'review', pause = null, every = 20 } = {}) {
  const all = db.tickets(), byId = new Map(all.map(t => [t.id, t]));
  const heads = new Set(all.map(t => t.parent).filter(Boolean));
  const outs = openOutcomes(db, { parentJob }).filter(o => !only || only.includes(o.id));
  // Open work of the other outcomes by repository, read once for the whole pass: what a count waiting for a release may wait on.
  const byRepo = new Map();
  for (const t of all) if (t.parent && t.repo && !heads.has(t.id) && OPEN_WORK.has(t.stage)) (byRepo.get(t.repo) ?? byRepo.set(t.repo, []).get(t.repo)).push(t);
  const kidIds = new Map();
  for (const t of all) if (t.parent) (kidIds.get(t.parent) ?? kidIds.set(t.parent, []).get(t.parent)).push(t.id);
  const out = new Map();
  for (const [i, o] of outs.entries()) {
    if (pause && i && i % every === 0) await pause();
    const lines = db.lines(o.id).filter(l => l.proof && l.state !== 'met' && l.mark?.state !== 'met');
    if (!lines.length) continue;
    const free = t => !needsOf(t.id, byId, kidIds).has(o.id); // it does not wait for this outcome
    const kids = db.children(o.id), repo = o.repo ?? kids.find(k => k.repo)?.repo ?? null;
    const open = kids.filter(k => !closed(k) && free(k)).map(k => ({ id: k.id, title: cut(k.title, 200) ?? '', stage: k.stage, line: k.line ?? null }));
    const parent = o.parent ? byId.get(o.parent) : null;
    const related = parent ? db.children(parent.id).filter(s => s.id !== o.id && !closed(s) && heads.has(s.id) && free(s)).slice(0, 10)
      .map(s => ({ id: s.id, title: cut(s.title, 200) ?? '', stage: s.stage, lines: db.lines(s.id).map(x => `${x.line}. ${cut(x.text, 200)}`).slice(0, 12) })) : [];
    const facts = lines.map(l => {
      const last = db.checkIns(o.id, l.line).at(-1) ?? null, unread = last?.unread === true || typeof last?.unread === 'string';
      return { key: `${o.id}:${l.line}`, line: l.line, outcome: cut(o.title, 200) ?? '', text: cut(l.text, 500) ?? '', how: cut(l.detail, 1000) ?? '',
        target: l.proof.target ?? null, source: sourceText(l.proof), trigger: l.proof.trigger ?? null,
        value: last?.value ?? null, lastRead: !last ? 'never' : unread ? 'unread' : last.skipped ? 'skipped' : 'read', readAt: iso(last?.made),
        failing: (Array.isArray(last?.items) ? last.items : []).filter(x => x && x.ok === false).map(x => String(x.name)).slice(0, 30),
        // What the source itself says is missing ("3 of 4 releases"), and the open work in the same repository that could bring it.
        sourceSaid: unread ? cut(last.reason ?? (typeof last.unread === 'string' ? last.unread : null), 500) : null,
        openTickets: open, related,
        sameRepo: unread && repo ? (byRepo.get(repo) ?? []).filter(t => t.parent !== o.id && free(t)).sort((a, b) => (a.stage === 'ready') - (b.stage === 'ready')).slice(0, 25).map(t => ({ id: t.id, title: cut(t.title, 200) ?? '', stage: t.stage })) : [] };
    });
    out.set(o.id, { outcome: o.id, repo, lane: o.lane ?? null, lines: facts });
  }
  return out;
}

// What the answer depends on: a new print asks again.
export const printOf = lines => JSON.stringify(lines.map(l => [l.key, l.failing, l.openTickets.map(t => t.id + t.stage), l.lastRead, String(l.sourceSaid ?? '').replace(/\b\d{9,}\b/g, '') || null]));

// Whether outcome `f` (its facts) is asked now. had: its kept answer; tried: when a run for it last started.
export function dueNow(db, f, now = db.now()) {
  const kept = db.kvJson(ANS + f.outcome), tried = Number(db.kv(TRIED + f.outcome) ?? 0);
  // An answer an older engine made of "the stream is off" alone is no answer.
  const had = Object.values(kept?.lines ?? {}).some(l => l.rows?.some(saysOff)) ? null : kept;
  if (now - Math.max(tried, had?.at ?? 0) < AGAIN_MS) return false; // at most twice an hour
  if (!had) return true;
  if (had.print !== printOf(f.lines)) return true;
  const rows = Object.values(had.lines ?? {}).flatMap(l => l.rows ?? []);
  if (rows.some(r => (Number.isFinite(r.expected) && r.expected < now) || (r.ticket && closed(db.ticket(r.ticket))))) return true;
  return now - had.at >= STALE_MS;
}
export const markTried = (db, outcome) => db.kv(TRIED + outcome, String(db.now()));

// The next start of a declared clock schedule { at: ["HH:MM"], days?: ["Mon"], tz, runs? }, after `now`: the runs-th start from now, so a
// job that must run three times gives the third. Null when it has no clock or none comes within 40 days.
const wallIn = (t, tz) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' }).formatToParts(t).map(p => [p.type, p.value]));
export function nextRun(s, now = Date.now()) {
  if (!Array.isArray(s?.at) || !s.at.length || typeof s.tz !== 'string') return null;
  const want = Math.max(1, Math.min(50, Number.isInteger(s.runs) ? s.runs : 1)), found = [];
  try {
    const times = s.at.map(hm => String(hm).split(':').map(Number)).filter(([h, m]) => h >= 0 && h < 24 && m >= 0 && m < 60).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (!times.length) return null;
    for (let d = 0; d < 40 && found.length < want; d++) {
      const day = wallIn(now + d * 86_400_000, s.tz);
      if (Array.isArray(s.days) && s.days.length && !s.days.some(x => String(x).slice(0, 3) === day.weekday)) continue;
      for (const [h, m] of times) {
        const guess = Date.UTC(+day.year, day.month - 1, +day.day, h, m), w = wallIn(guess, s.tz);
        const t = guess - (Date.UTC(+w.year, w.month - 1, +w.day, +w.hour, +w.minute) - guess);
        if (t > now && found.length < want && !found.includes(t)) found.push(t);
      }
    }
  } catch { return null; }
  return found.length === want ? found.at(-1) : null;
}
const clockWords = s => (s.at.length > 3 ? `${s.at.length} times a day` : `${s.days?.length ? s.days.join(', ') : 'every day'} ${s.at.map(hm => { const [h, m] = String(hm).split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; }).join(', ')} ${s.tz}`);

// A row's link: a GitHub address as given, or a file of the outcome's repository that is there. repo: { path, github } or null.
export function linkOf(r, repo, exists = existsSync) {
  if (typeof r.url === 'string' && /^https:\/\/github\.com\/[^\s"'<>]+$/.test(r.url)) return r.url;
  const [file, n] = String(r.file ?? '').split(':');
  if (!repo?.path || !repo.github || !file) return null;
  const root = resolve(repo.path), at = resolve(root, file);
  if (!at.startsWith(root + sep) || !exists(at)) return null;
  return `https://github.com/${repo.github}/blob/HEAD/${at.slice(root.length + 1).split(sep).join('/')}${Number(n) > 0 ? `#L${Number(n)}` : ''}`;
}

const row = (what, extra = {}) => ({ what, url: null, ticket: null, line: null, state: null, expected: null, exact: false, resolves: [], ...extra });
// The rows code gives a line with none: a held outcome, what the source still counts, or an outcome that only watches.
export function fallback(f, l, { held = false, look = null, now = Date.now() } = {}) {
  if (held) return [row('This outcome is on hold (a stop sign is on it)')];
  const count = l.sourceSaid?.match(/only (\d+) of (\d+) (.+?) (?:have|has) /);
  if (count && +count[2] > +count[1]) return [row(`${count[2] - count[1]} more ${count[3]} (${count[1]} of ${count[2]} so far)`)];
  if (look?.why === 'watch' && look.at > now) return [row('The next look at this outcome', { expected: look.at, exact: true })];
  return [];
}

// The lines of the agent's answer, checked: { "<key>": { blocked, rows } } for each line of `f`. Throws when the answer has no
// `waiting` object. A row is kept only with a link (linkOf) or a ticket the facts name.
export function readAnswer(answer, f, { repo = null, now = Date.now(), exists = existsSync } = {}) {
  const got = answer?.waitingOn;
  if (!got || typeof got !== 'object' || Array.isArray(got)) throw new Error('the answer has no "waitingOn" object: give {"<key>":{"blocked":<bool>,"rows":[...]}} for each line');
  const lines = {};
  for (const l of f.lines) {
    const g = got[l.key], known = [...l.openTickets, ...l.related, ...l.sameRepo];
    const rows = (Array.isArray(g?.rows) ? g.rows : []).filter(r => r && typeof r.what === 'string' && r.what.trim()).slice(0, 12).map(r => {
      const url = linkOf(r, repo, exists), t = known.find(x => x.id === r.ticket) ?? null;
      const run = url ? nextRun(r.schedule, now) : null, guess = Date.parse(r.estimate), at = run ?? (guess > now ? guess : null);
      return { what: r.what.trim().slice(0, 120), url, ticket: t?.id ?? null, line: t && Number.isInteger(r.line) ? r.line : null, state: t ? STATE[t.stage] ?? 'n' : null,
        expected: at, exact: run !== null, purpose: cut(r.purpose, 200), job: cut(r.job, 120), runsOn: cut(r.runsOn, 120),
        schedule: run !== null ? clockWords(r.schedule) : cut(r.repeats, 120), resolves: (Array.isArray(r.resolves) ? r.resolves : []).filter(x => l.failing.includes(x)) };
    }).filter(r => r.ticket || r.url);
    lines[l.key] = { blocked: !!g?.blocked && rows.length > 0, rows };
  }
  return lines;
}

// Keep the answer of outcome `f`: lines with no row take the code's fallback rows.
export function keepAnswer(db, f, lines, { print = printOf(f.lines), why = {} } = {}) {
  const now = db.now(), out = {};
  for (const l of f.lines) {
    const got = lines?.[l.key] ?? { blocked: false, rows: [] };
    out[l.key] = got.rows.length ? got : { blocked: false, rows: fallback(f, l, { ...why, now }) };
  }
  db.kvJson(ANS + f.outcome, { at: now, print, lines: out });
  return out;
}

// The answers of outcomes no longer open, or with no line left to wait, are dropped.
export function dropGone(db, facts) {
  for (const k of db.kvKeys(ANS)) if (!facts.has(k.slice(ANS.length))) db.kvDelete(k);
  for (const k of db.kvKeys(TRIED)) if (!facts.has(k.slice(TRIED.length))) db.kvDelete(k);
  for (const k of db.kvKeys(OFF)) if (!facts.has(k.slice(OFF.length))) db.kvDelete(k);
}

// GET /api/waiting: { made, lines } from the kept answers alone (no ticket list is read), with each named ticket's stage as it is now.
export function waitingView(db) {
  let made = 0;
  const lines = {};
  for (const v of db.kvPrefixed(ANS).values()) {
    let a;
    try { a = JSON.parse(v); } catch { continue; }
    if (!a?.lines) continue;
    made = Math.max(made, a.at ?? 0);
    for (const [key, l] of Object.entries(a.lines)) lines[key] = { ...l, rows: (l.rows ?? []).filter(r => !saysOff(r)).map(r => (r.ticket ? { ...r, state: STATE[db.ticket(r.ticket)?.stage] ?? r.state } : r)) };
  }
  // A work stream that is off: its row stands above each line's own waits, and alone on a line not answered yet.
  for (const v of db.kvPrefixed(OFF).values()) {
    let o;
    try { o = JSON.parse(v); } catch { continue; }
    for (const key of o?.keys ?? []) {
      const l = lines[key] ?? { blocked: false, rows: [] };
      lines[key] = { ...l, rows: [row(offText(o.name)), ...l.rows] };
    }
  }
  return { made: made || null, lines };
}

// The facts step: the facts of one outcome, with the folder of its repository for the agent to read.
export async function factsStep(db, ticket, { repoInfo = {}, parentJob = 'review' } = {}) {
  const f = (await waitingFacts(db, { only: [ticket.id], parentJob })).get(ticket.id) ?? { outcome: ticket.id, repo: null, lane: null, lines: [] };
  const repo = f.repo ? repoInfo[f.repo] ?? null : null;
  return { ...f, now: iso(db.now()), repoDir: repo?.path ?? null, nextLook: nextReview(db, db.ticket(ticket.id) ?? ticket) };
}

const sent = (db, ticket, run) => db.entries(ticket, 'instruction').filter(x => x.key.startsWith(`redo:${run}:`)).length;
// The save step: the answer checked and kept. An answer the engine cannot read goes back once; then the lines keep their fallback
// rows and no print, so the outcome is asked again after AGAIN_MS.
export function saveStep(db, run, ticket, outputs, { repoInfo = {} } = {}) {
  const f = outputs.facts ?? { outcome: ticket.id, lines: [] }, repo = f.repo ? repoInfo[f.repo] ?? null : null;
  const why = { look: f.nextLook ?? null };
  try {
    const lines = readAnswer(outputs.ask, f, { repo, now: db.now() });
    const kept = keepAnswer(db, f, lines, { why });
    return { lines: Object.keys(kept).length, rows: Object.values(kept).reduce((a, l) => a + l.rows.length, 0) };
  } catch (e) {
    if (sent(db, ticket.id, run) < WAITING_SENDS) throw Object.assign(e, { reask: `The engine cannot read your answer: ${e.message}. Send the whole RESULT line again.` });
    keepAnswer(db, f, {}, { print: null, why });
    return { lines: f.lines.length, rows: 0, refused: e.message };
  }
}

// The outcomes the controller may ask now, in board order, and the ones it answers by code alone (a stop sign holds them: no run
// starts there). off(t): the name of t's work stream when it is off, else null; it is noted for the view. held(id): a stop sign holds it.
export async function waitingPass(db, { off = () => null, held = () => false, parentJob = 'review', pause = null } = {}) {
  const facts = await waitingFacts(db, { parentJob, pause });
  dropGone(db, facts);
  const ask = [];
  for (const f of facts.values()) {
    const t = db.ticket(f.outcome), stream = t ? off(t) : null;
    if (stream) db.kvJson(OFF + f.outcome, { name: stream, keys: f.lines.map(l => l.key) });
    else if (db.kv(OFF + f.outcome) !== null) db.kvDelete(OFF + f.outcome);
    if (held(f.outcome)) {
      const had = db.kvJson(ANS + f.outcome), print = `${printOf(f.lines)}|held`;
      if (had?.print !== print) keepAnswer(db, f, {}, { print, why: { held: true } });
      continue;
    }
    if (dueNow(db, f)) ask.push(f.outcome);
  }
  // Those with no answer yet first.
  return ask.sort((a, b) => Number(db.kv(ANS + a) !== null) - Number(db.kv(ANS + b) !== null));
}

export const indexFile = (base, template) => (existsSync(join(base, WAITING_INDEX)) ? join(base, WAITING_INDEX) : join(template, WAITING_INDEX));
