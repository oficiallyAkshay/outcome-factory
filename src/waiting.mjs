// What each proof line that is not met waits on. The proof check writes it on every check of the line (src/proof-read.mjs countProofs,
// skipCheck), and GET /api/waiting serves it: each Done-when line with a proof that is not met has a short list of rows, the real things
// it waits for (an open ticket, a scheduled run that brings its data, a release), each with a time when one is known.
//
// One writer for each fact:
//   - Code writes what code knows, on every check (keepWaits): the open tickets under the line, the count of what is still to come,
//     the outcome's next look, the line's next check (a time, or the event that wakes it), and a stop sign that holds the outcome.
//     The row for a work stream that is off is never kept: the view adds it from what is off at that moment.
//   - The proof check's own agent step (index/proof-check.md) gives the rest: scheduled runs, releases, files. Its answer carries
//     `waitingOn` beside the check-ins. It is asked only when the outcome has no answer yet, its facts changed (printOf), a time an
//     answer named has passed, or a ticket it named is closed. A code-read check, which has no run, leaves its check pending for one
//     (src/proof-read.mjs readCoded), which has that agent step and nothing else to read.
// The answer is kept in the store (kv `waiting:model:<outcome>`), the rows in `waiting:ans:<outcome>`, so a restart asks nothing again.
// The rules:
//   - A row must link to something real: a ticket of the facts, a file of the outcome's repository that is there, or a GitHub address.
//   - A clock time is worked out here from the schedule the file declares (nextRun), never taken from the model; an estimate the model
//     gives for a job with no fixed clock is kept only when it is still ahead, and is shown as approximate.
//   - A ticket that itself waits for the outcome is never named: it would show a loop that nothing can end. Every check looks again, so a
//     ticket the kept answer named goes once it comes to wait for the outcome.
import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { sourceText } from './proof-typed.mjs';
import { CLOSED_STAGE } from './stage.mjs';
import { nextReview } from './gap-lines.mjs';
import { nextCheckOf } from './proof-schedule.mjs';
import { signOf } from './sign.mjs';

const ANS = 'waiting:ans:', MODEL = 'waiting:model:';
const offText = name => `The ${name} work stream is off, so nothing starts`;
// A ticket's stage as the page's cell letter.
export const STATE = { done: 'd', running: 'r', waiting: 'q', stopped: 'x', ready: 'n', new: 'n' };
const OPEN_WORK = new Set(['running', 'waiting', 'ready']);
const EVENTS = { 'pr-merged': 'merged pull request', 'ci-finished': 'finished CI run', 'release-published': 'published release' };
const iso = ms => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const closed = t => !t || CLOSED_STAGE.includes(t.stage);
const cut = (s, n) => (s == null ? null : String(s).slice(0, n));

// Every open ticket that must end before ticket `id` can start: its blockers and those of each outcome above it, with the open children
// of each and all that those need in turn.
function needs(db, id, seen = new Set()) {
  for (let t = db.ticket(id), up = new Set(); t && !up.has(t.id); up.add(t.id), t = t.parent ? db.ticket(t.parent) : null) for (const b of t.blockers ?? []) {
    if (seen.has(b) || closed(db.ticket(b))) continue;
    seen.add(b); needs(db, b, seen);
    for (const k of db.children(b)) if (!seen.has(k.id) && !closed(k)) { seen.add(k.id); needs(db, k.id, seen); }
  }
  return seen;
}

// The facts of outcome `o`'s lines that are not met and have a proof, read from the outcome's own tickets alone: { outcome, repo, repoDir, lines }, or null.
export function waitFacts(db, o, { repoInfo = {} } = {}) {
  const lines = db.lines(o.id).filter(l => l.proof && l.state !== 'met' && l.mark?.state !== 'met');
  if (!lines.length) return null;
  const kids = db.children(o.id), repo = o.repo ?? kids.find(k => k.repo)?.repo ?? null;
  // A ticket that waits for this outcome is left out.
  const open = kids.filter(k => !closed(k) && !needs(db, k.id).has(o.id)).map(k => ({ id: k.id, title: cut(k.title, 200) ?? '', stage: k.stage, line: k.line ?? null }));
  return { outcome: o.id, repo, repoDir: repoInfo[repo]?.path ?? null, lines: lines.map(l => {
    const last = db.checkIns(o.id, l.line).at(-1) ?? null, unread = last?.unread === true || typeof last?.unread === 'string';
    return { key: `${o.id}:${l.line}`, line: l.line, outcome: cut(o.title, 200) ?? '', text: cut(l.text, 500) ?? '', how: cut(l.detail, 1000) ?? '',
      target: l.proof.target ?? null, source: sourceText(l.proof), trigger: l.proof.trigger ?? null,
      value: last?.value ?? null, lastRead: !last ? 'never' : unread ? 'unread' : last.skipped ? 'skipped' : 'read', readAt: iso(last?.made),
      failing: (Array.isArray(last?.items) ? last.items : []).filter(x => x && x.ok === false).map(x => String(x.name)).slice(0, 30),
      // What the source itself says is missing ("3 of 4 releases").
      sourceSaid: unread ? cut(last.reason ?? (typeof last.unread === 'string' ? last.unread : null), 500) : null, openTickets: open };
  }) };
}

// What only the agent reads: the facts with the other open outcomes beside this one and the open work of its repository.
function withReach(db, o, f) {
  const parent = o.parent ? db.ticket(o.parent) : null, free = t => !needs(db, t.id).has(o.id);
  const related = parent ? db.children(parent.id).filter(s => s.id !== o.id && !closed(s) && db.children(s.id).length && free(s)).slice(0, 10)
    .map(s => ({ id: s.id, title: cut(s.title, 200) ?? '', stage: s.stage, lines: db.lines(s.id).map(x => `${x.line}. ${cut(x.text, 200)}`).slice(0, 12) })) : [];
  const same = f.repo && f.lines.some(l => l.sourceSaid) ? db.tickets().filter(t => t.repo === f.repo && t.parent && t.parent !== o.id && OPEN_WORK.has(t.stage) && !db.children(t.id).length && free(t))
    .sort((a, b) => (a.stage === 'ready') - (b.stage === 'ready')).slice(0, 25).map(t => ({ id: t.id, title: cut(t.title, 200) ?? '', stage: t.stage })) : [];
  return { ...f, now: iso(db.now()), lines: f.lines.map(l => ({ ...l, related, sameRepo: l.sourceSaid ? same : [] })) };
}

// What the answer depends on: a new print asks again.
export const printOf = lines => JSON.stringify(lines.map(l => [l.key, l.failing, l.openTickets.map(t => t.id + t.stage), l.lastRead, String(l.sourceSaid ?? '').replace(/\b\d{9,}\b/g, '') || null]));

// Whether the agent is asked now: no answer yet, new facts, a time an answer named has passed, or a ticket it named is closed.
function modelDue(db, f, now = db.now()) {
  const had = db.kvJson(MODEL + f.outcome);
  if (!had || had.print !== printOf(f.lines)) return true;
  return Object.values(had.lines ?? {}).flatMap(l => l.rows ?? []).some(r => (Number.isFinite(r.expected) && r.expected < now) || (r.ticket && closed(db.ticket(r.ticket))));
}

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

// The lines of the agent's answer, checked: { "<key>": { blocked, rows } } for each line of `f`. Throws when the answer has no
// `waiting` object. A row is kept only with a link (linkOf) or a ticket the facts name.
export function readAnswer(answer, f, { repo = null, now = Date.now(), exists = existsSync } = {}) {
  const got = answer?.waitingOn;
  if (!got || typeof got !== 'object' || Array.isArray(got)) throw new Error('the answer has no "waitingOn" object: give {"<key>":{"blocked":<bool>,"rows":[...]}} for each line');
  const lines = {};
  for (const l of f.lines) {
    const g = got[l.key], known = [...l.openTickets, ...(l.related ?? []), ...(l.sameRepo ?? [])];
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


const row = (what, extra = {}) => ({ what, url: null, ticket: null, line: null, state: null, expected: null, exact: false, resolves: [], ...extra });

// The rows code gives a line, [first, last]: its open tickets, what it counts still to come and the outcome's next look; then its next
// check (a time, or the event that wakes it), which stands last, after the agent's rows. A stop sign on the outcome leaves one row.
function codeRows(db, f, l, line, { held, look, now }) {
  if (held) return [[row('This outcome is on hold (a stop sign is on it)')], []];
  const out = l.openTickets.filter(t => t.line === l.line).map(t => row(t.title.slice(0, 120), { ticket: t.id, line: l.line, state: STATE[t.stage] ?? 'n' }));
  const count = l.sourceSaid?.match(/only (\d+) of (\d+) (.+?) (?:have|has) /);
  if (count && +count[2] > +count[1]) out.push(row(`${count[2] - count[1]} more ${count[3]} (${count[1]} of ${count[2]} so far)`));
  if (look?.why === 'watch' && look.at > now) out.push(row('The next look at this outcome', { expected: look.at, exact: true }));
  const next = nextCheckOf(db, f.outcome, line);
  const last = next?.at > now && ['clock', 'daily', 'due'].includes(next.kind) ? [row('The next check of this line', { expected: next.at, exact: true })]
    : next?.kind === 'event' ? [row(`The next ${EVENTS[next.event] ?? next.event}`, next.wake ? { expected: next.wake, exact: true } : {})] : [];
  return [out, last];
}

const behind = (db, o) => { const v = db.board(); return !!signOf(o, x => v.byId.get(x), x => v.kids.get(x) ?? [], (v.signs ??= new Map())); };
const open = o => !!o && o.intent === 'open' && !closed(o);

// Write the rows of outcome `id`'s lines: code's rows and the agent's last answer. Called on every check of the outcome, and never
// reads the tickets of the whole board.
export function keepWaits(db, id, { repoInfo = {} } = {}) {
  const o = db.ticket(id), f = open(o) ? waitFacts(db, o, { repoInfo }) : null;
  if (!f) { for (const k of [ANS, MODEL, 'waiting:tried:', 'waiting:off:']) db.kvDelete(k + id); return; } // the last two: kept by an older engine
  const now = db.now(), held = behind(db, o), model = db.kvJson(MODEL + id)?.lines ?? {}, look = nextReview(db, o), all = db.lines(id), lines = {};
  for (const l of f.lines) {
    const mine = held ? { rows: [] } : model[l.key] ?? { rows: [] }, [code, next] = codeRows(db, f, l, all.find(x => x.line === l.line), { held, look, now });
    const rows = [...code, ...mine.rows.filter(r => !(r.ticket && (closed(db.ticket(r.ticket)) || needs(db, r.ticket).has(id) || code.some(c => c.ticket === r.ticket)))), ...next];
    lines[l.key] = { blocked: !!mine.blocked && rows.length > 0, rows };
  }
  if (JSON.stringify(db.kvJson(ANS + id)?.lines) !== JSON.stringify(lines)) db.kvJson(ANS + id, { at: now, lines });
}

// The facts the check's agent step is given for the waits of outcome `o`, when it is asked now, else null. Reads only.
export function askWaits(db, o, { repoInfo = {} } = {}) {
  const f = open(o) ? waitFacts(db, o, { repoInfo }) : null;
  return f && !behind(db, o) && modelDue(db, f) ? withReach(db, o, f) : null;
}

// The agent's answer (`answer.waitingOn`), checked and kept for the facts `asked` gave it. An answer the engine cannot read, or none,
// keeps the last rows and is asked for again only when the facts change: the proof check never sends its answer back for this.
export function saveModel(db, o, answer, asked, { repoInfo = {} } = {}) {
  let lines = db.kvJson(MODEL + o.id)?.lines ?? {};
  try { lines = readAnswer(answer, asked, { repo: asked.repo ? repoInfo[asked.repo] ?? null : null, now: db.now() }); } catch { /* kept as it was */ }
  const f = waitFacts(db, o, { repoInfo });
  if (f) db.kvJson(MODEL + o.id, { at: db.now(), print: printOf(f.lines), lines });
}

// GET /api/waiting: { made, lines } from the kept rows alone, with each named ticket's stage as it is now. off(t): the name of the work
// stream of ticket t when it is off, else null: its row stands above each line's own, worked out here and never kept.
export function waitingView(db, { off = () => null } = {}) {
  let made = 0;
  const lines = {};
  for (const k of db.kvKeys(ANS)) {
    const id = k.slice(ANS.length), a = db.kvJson(k), t = db.ticket(id);
    if (!a?.lines || !t || t.intent !== 'open' || closed(t)) continue;
    made = Math.max(made, a.at ?? 0);
    const stream = off(t);
    for (const [key, l] of Object.entries(a.lines)) lines[key] = { ...l, rows: [...(stream ? [row(offText(stream))] : []), ...l.rows.map(r => (r.ticket ? { ...r, state: STATE[db.ticket(r.ticket)?.stage] ?? r.state } : r))] };
  }
  return { made: made || null, lines };
}
