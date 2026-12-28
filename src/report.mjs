// The done report of an outcome (schemas/report.json). When an outcome closes (its stage becomes done or stopped), the controller
// starts a run of the job `report` on it: a code step reads the outcome's board data, an agent writes the report and picks the
// impact measures, and a code step checks the report and saves it (db.saveReport). A report in a bad shape goes back to the agent
// once; a second bad one raises an alarm and nothing is saved. A report run never changes the outcome's stage (src/stage.mjs).
// `outcome-factory report <id>` runs it again for one closed outcome. `report missing` lists the closed outcomes with no saved
// report or a saved one that no longer fits schemas/report.json, and `report backfill` asks for each one not already asked for.
import { settled, isGate } from './router.mjs';
import { validate } from './schema.mjs';
import { CLOSED_STAGE } from './stage.mjs';

export const REPORT_JOB = 'report';
export const REPORT_INDEX = 'index/report.md';
export const REPORT_RUNBOOK = { id: REPORT_JOB, description: 'Write the done report of an outcome that closed: a full report when it was met, a short one when it was cancelled or stopped.',
  steps: [
    { id: 'data', label: "Reading the outcome's board data", kind: 'code', run: 'report.data' },
    { id: 'report', label: 'Writing the done report', kind: 'agent', index: REPORT_INDEX, retries: 1 },
    { id: 'save', label: 'Checking and saving the report', kind: 'code', run: 'report.save', onFail: 'report', maxRedo: 1 }] };

export const PREVIEW = 'report:preview:'; // the preview of an open outcome's report: kept apart from saved reports, never final
const SINCE = 'report:since', WANT = 'report:want:', SEEN = 'report:seen:', ASKED = 'report:constraints-asked';
const iso = ms => (ms == null ? null : new Date(ms).toISOString());
const cut = (s, n) => (s == null ? null : String(s).slice(0, n));

// The kind a closed outcome's report takes: full when it is done, short when it was cancelled or stopped.
// An outcome still open is read as done: its preview is a full report.
export const kindOf = t => (t?.stage === 'done' || (t && !settled(t)) ? 'full' : 'short');

// The last close of an outcome: its newest stage entry to done or stopped.
const lastClose = (db, id) => db.entries(id, 'stage').filter(e => CLOSED_STAGE.includes(e.body?.stage)).at(-1) ?? null;

// An outcome: a ticket of the parent job, or a ticket with no parent (its own outcome: built by its own run, or cancelled before
// any job), never a gate. A child ticket is part of its outcome's report.
const isOutcome = (t, parentJob) => !isGate(t) && (t.job === parentJob || !t.parent);

// Ask for a report of one closed outcome (the command, through an event). An open outcome has no report yet; with `preview` it
// gets a preview, written the same way as a full report but kept under PREVIEW, never saved as its report, with no close.
export function wantReport(db, id, { preview = false } = {}) {
  const t = db.ticket(id);
  if (!t) return { error: `no ticket ${id}` };
  if (preview && !settled(t) && !isGate(t)) { db.kv(`${WANT}${id}`, '1'); return { ok: true }; }
  if (!settled(t)) return { error: `${id} is ${t.stage}: only a closed outcome (done or stopped) gets a report` };
  db.kv(`${WANT}${id}`, '1');
  return { ok: true };
}

// The outcomes whose report is due: each one asked for by id, and each outcome (isOutcome) that closed since the
// engine first looked, once per close. Outcomes closed before that wait for the backfill: a first start writes no reports for
// the whole history.
export function reportsDue(db, { parentJob = 'review' } = {}) {
  let since = Number(db.kv(SINCE));
  if (!since) { since = db.now(); db.kv(SINCE, since); }
  const due = new Set(db.kvKeys(WANT).map(k => k.slice(WANT.length)).filter(id => db.ticket(id)));
  for (const t of db.tickets()) {
    if (!isOutcome(t, parentJob) || !settled(t) || (t.updated ?? 0) < since || due.has(t.id)) continue;
    const close = lastClose(db, t.id);
    if (close && close.at >= since && db.kv(`${SEEN}${t.id}`) !== close.key) due.add(t.id);
  }
  return [...due];
}

// The backfill's check: each outcome that closed at or after `since` (ms) and has no saved report, or a saved one that fails the
// current schemas/report.json (`invalid`, with its first reasons: a report saved before the schema grew stricter), oldest close
// first. `teams` narrows it to those boards (a tracker team, or the source of an outcome the engine made). `queued` says a report
// is already asked for or being written, so a second backfill asks for none of them again.
export function reportsMissing(db, { since = 0, teams = null, parentJob = 'review' } = {}) {
  const writing = new Set(db.openRuns().filter(r => r.job === REPORT_JOB).map(r => r.ticket));
  const asked = new Set(db.pendingEvents().filter(e => e.type === 'report').map(e => e.ticket));
  return db.tickets()
    .filter(t => isOutcome(t, parentJob) && settled(t) && (!teams || teams.includes(t.team ?? t.source)))
    .map(t => { const r = db.report(t.id); return { t, errors: r ? [...validate('report', r), ...leftOut(db, t, r)] : null, close: lastClose(db, t.id) }; })
    .filter(({ errors, close }) => (!errors || errors.length) && close && close.at >= since)
    .sort((a, b) => a.close.at - b.close.at)
    .map(({ t, errors, close }) => ({ id: t.id, kind: kindOf(t), stage: t.stage, intent: t.intent, closed: iso(close.at),
      ...(errors && { invalid: errors.slice(0, 3).map(e => `${e.path}: ${e.message}`) }),
      queued: writing.has(t.id) || asked.has(t.id) || db.kv(`${WANT}${t.id}`) !== null }));
}

// A saved report that leaves out an order of the outcome (a report saved before it listed constraints) fails the backfill's check.
const leftOut = (db, t, r) => {
  const n = unsaid(r, { orders: ownerOrders(db, t) }).length;
  return n ? [{ path: '$.constraints', message: `leaves out ${n} of the outcome's constraints` }] : [];
};

// Once: ask again for each saved report that leaves out a constraint of its outcome, so past reports get their Constraints.
export function askConstraints(db, opts) {
  if (db.kv(ASKED)) return 0;
  const due = reportsMissing(db, opts).filter(m => !m.queued && m.invalid?.some(x => x.startsWith('$.constraints:')));
  for (const m of due) wantReport(db, m.id);
  db.kv(ASKED, String(due.length));
  return due.length;
}

// A report run started for this outcome: this close is taken, and an ask by id is spent.
export function reportStarted(db, id) {
  const close = lastClose(db, id);
  if (close) db.kv(`${SEEN}${id}`, close.key);
  db.kvDelete(`${WANT}${id}`);
}

// A line's state as the report shows it: a line the owner's answer waived or dropped (its `settled`, src/watch.mjs) is stored met
// so the outcome can close, and reads waived or dropped, never met.
const stateOf = l => l.settled?.kind ?? l.state;
// Each report line of a waived or dropped line takes that state, and its evidence names the answer when the agent's does not.
function settleLines(db, id, r) {
  const settled = new Map(db.lines(id).filter(l => l.settled).map(l => [l.line, l]));
  for (const x of Array.isArray(r.lines) ? r.lines : []) {
    const l = settled.get(x?.line);
    if (!l) continue;
    x.state = l.settled.kind;
    if (!String(x.evidence ?? '').includes(l.settled.ticket)) x.evidence = l.evidence;
  }
}

// What the report's agent reads: the outcome, its lines, child tickets, merged pull requests, runs, alarms, review verdicts and
// the owner's questions and answers. The database is named read-only, so the agent can read more and a measure can name it.
export function reportData(db, ticket) {
  const t = db.ticket(ticket.id) ?? ticket;
  const kids = db.children(t.id);
  const runsOf = id => db.runsOf(id).filter(r => r.job !== REPORT_JOB);
  const pulls = id => runsOf(id).filter(r => db.pr(r.id)).map(r => ({ number: db.pr(r.id), kind: db.meta(`kind:${r.id}`) ?? null, run: r.id, state: r.state, ended: iso(r.ended) }));
  const runRow = r => ({ id: r.id, ticket: r.ticket, job: r.job, state: r.state, reason: r.end_reason ?? null, started: iso(r.started), ended: iso(r.ended) });
  const reviews = runsOf(t.id).filter(r => r.job !== REPORT_JOB).map(r => {
    const s = db.runSteps(r.id).findLast(x => x.output?.status && x.output?.verdict !== undefined);
    return s ? { run: r.id, at: iso(s.at), verdict: s.output.verdict, result: cut(s.output.result, 1500), lines: s.output.lines ?? null } : null;
  }).filter(Boolean);
  const failed = runsOf(t.id).filter(r => r.state === 'failed').at(-1);
  const failure = failed ? db.runSteps(failed.id).findLast(s => s.state === 'failed')?.output?.error ?? null : null;
  const said = kind => db.entries(t.id, kind).map(e => ({ round: e.round ?? null, at: iso(e.at), text: cut(e.body?.text ?? e.body?.choice, 1500), ...(e.body?.choice ? { choice: e.body.choice } : {}) }));
  const created = db.entries(t.id, 'stage')[0]?.at ?? null, close = lastClose(db, t.id);
  return {
    outcome: t.id, kind: kindOf(t), at: iso(db.now()),
    title: t.title, body: t.body, stage: t.stage, intent: t.intent, repo: t.repo ?? null,
    started: iso(created), ended: iso(close?.at),
    stopped: kindOf(t) === 'short' ? { cancelled: t.intent === 'cancelled', failure: cut(failure, 2000), lastRun: failed ? runRow(failed) : null } : null,
    lines: db.lines(t.id).map(l => ({ line: l.line, key: l.key, text: l.text, detail: l.detail, state: stateOf(l), value: l.value, evidence: l.evidence, method: l.method })),
    children: kids.map(k => ({ id: k.id, title: k.title, stage: k.stage, kind: k.kind, line: k.line ?? null, repo: k.repo ?? null, pulls: pulls(k.id), alarms: db.alarms(k.id).map(a => cut(a.text, 500)) })),
    runs: [t, ...kids].flatMap(x => runsOf(x.id)).map(runRow).slice(-200),
    alarms: db.alarms(t.id).map(a => ({ text: cut(a.text, 500), count: a.count })),
    reviews: reviews.slice(-20),
    questions: said('question').slice(-20), answers: said('answer').slice(-20),
    orders: ownerOrders(db, t),
    report: db.report(t.id),
    database: db.file ? `file:${db.file}?mode=ro` : null,
  };
}

// The owner's orders on the outcome and its child tickets: each ruling of the outcome's ticket text (its "## Rulings" bullets),
// then each note of his the engine read as an instruction (src/questions.mjs, takeNote), oldest first. `text` is the order in
// plain words, `words` his own note. Each is a constraint of the done report.
export function ownerOrders(db, t) {
  const notes = [t, ...db.children(t.id)].flatMap(x => db.entries(x.id, 'instruction')
    .filter(e => e.key.startsWith(`n:${x.id}:`) && e.body?.text)
    .map(e => ({ ticket: x.id, at: iso(e.at), text: cut(e.body.text, 500), words: cut(e.body.note, 1500) })));
  const all = [...rulings(t.body).map(text => ({ ticket: t.id, at: null, text: cut(text, 500), words: null })), ...notes];
  return all.filter((o, i) => all.findIndex(x => x.text === o.text) === i);
}

// The bullets of a ticket text's "## Rulings" sections, in plain words: a nested bullet joins its parent, a link keeps its text.
export function rulings(body) {
  const out = [];
  let on = false;
  for (const line of String(body ?? '').split('\n')) {
    if (/^#{1,6}\s/.test(line)) { on = /^##\s+Rulings\b/i.test(line); continue; }
    if (!on || !line.trim()) continue;
    const top = /^[*-]\s+(.*)/.exec(line);
    if (top) out.push(top[1]);
    else if (/^\s+\S/.test(line) && out.length) out[out.length - 1] += ` ${line.trim().replace(/^[*-]\s+/, '')}`;
    else on = false;
  }
  return out.map(x => x.replace(/\[([^\]]*)\]\(<?[^)>]*>?\)/g, '$1').replace(/\\([[\]_*`])/g, '$1').replace(/\*\*/g, '').trim()).filter(Boolean);
}

// Check the agent's report and save it. A bad one goes back to the agent with each reason while a redo is left (the step's
// onFail); after that an alarm says why and nothing is saved.
// A list of texts (a short report's done and left, a line's changes) given as objects is read as their text: OSS-2423 and OSS-2426
// were sent back for "$.done[0]: expected string, got object" (2026-12-12). The text is the object's text, title, line, what or
// summary, else its string values joined. An object with no text is left for the check to refuse.
const TEXT_KEYS = ['text', 'title', 'line', 'what', 'summary'];
const asText = x => {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return x;
  for (const k of TEXT_KEYS) if (typeof x[k] === 'string' && x[k].trim()) return x[k];
  const all = Object.values(x).filter(v => typeof v === 'string' && v.trim());
  return all.length ? all.join(': ') : x;
};
const mendList = (o, k) => { if (o && Array.isArray(o[k])) o[k] = o[k].map(asText); };
// Shape slips that lose nothing when mended, each sent back at least once in a day (2026-12-12): a pull request's `merged` given as
// true or false (it is a time; the flag says nothing the list does not), a changed file or a repository given as a bare text, and
// a timeline item that names its `event` with no `text`.
const mendShapes = r => {
  const c = r?.changed;
  for (const p of Array.isArray(c?.pullRequests) ? c.pullRequests : []) if (p && typeof p.merged === 'boolean') delete p.merged;
  if (c && Array.isArray(c.files)) c.files = c.files.map(f => (typeof f === 'string' && f.trim() ? { path: f.trim(), what: 'Changed.' } : f));
  if (Array.isArray(r?.repos)) r.repos = r.repos.map(x => (typeof x === 'string' && x.trim() ? { name: x.trim(), what: x.trim() } : x));
  for (const t of Array.isArray(r?.timeline) ? r.timeline : []) if (t && t.text == null && typeof t.event === 'string') { t.text = t.event; delete t.event; }
};
export function mendTexts(r) {
  mendList(r, 'done'); mendList(r, 'left');
  for (const l of Array.isArray(r?.lines) ? r.lines : []) mendList(l, 'changes');
  mendShapes(r);
  return r;
}

// The Work block's six counts, in the design's order, read from the board when the report is saved (the agent's own counts are
// replaced: one report showed Tickets, Pull requests and Runs). Filed on the way: a child an engine run filed while the outcome ran
// (a later review round, a proof or finding watch, a chat ask), not one of the plan's: those filed by `outcome:` and `file:` keys, or,
// with none, by the first review round that filed (an outcome with no plan gets its first tickets there). Factory fixes: the report's
// own fixes list, so the count matches its tab. New outcomes filed: by the outcome or any of its child tickets.
export function workCounts(db, t, r) {
  const kids = db.children(t.id).filter(k => !isGate(k)), ids = new Set(kids.map(k => k.id));
  const made = db.entries(t.id, 'made').filter(e => ids.has(e.body?.id) && !e.key.endsWith(':outcome'));
  const runOf = e => /^made:(.+):\d+$/.exec(e.key)?.[1];
  const first = made.some(e => /^(outcome|file):/.test(e.key)) ? null : made.map(runOf).find(Boolean);
  const filed = new Set(made.filter(e => !/^(outcome|file):/.test(e.key) && (!first || runOf(e) !== first)).map(e => e.body.id));
  const outcomes = db.filedOutcomes();
  return {
    ticketsDone: kids.filter(k => k.stage === 'done').length,
    filed: filed.size,
    fixes: Array.isArray(r.fixes) ? r.fixes.length : 0,
    reviews: db.runsOf(t.id).filter(x => x.job === t.job && x.job !== REPORT_JOB).length,
    cancelled: kids.filter(k => k.intent === 'cancelled' && k.stage !== 'done').length,
    outcomesFiled: new Set([t.id, ...ids].flatMap(id => (outcomes.get(id) ?? []).map(o => o.id))).size,
  };
}

// The facts the agent would only copy, filled from the board data: each "Done when" line it left out (or gave with no text), and the
// merged pull requests of the child tickets when it listed none. What it did give stays as it wrote it.
export function fillFacts(r, want) {
  const have = new Map((Array.isArray(r.lines) ? r.lines : []).filter(x => x && typeof x === 'object').map(x => [x.line, x]));
  for (const l of want.lines ?? []) {
    const x = have.get(l.line);
    if (x) { x.text = String(x.text ?? '').trim() ? x.text : l.text; x.key ??= l.key; }
    else (r.lines = Array.isArray(r.lines) ? r.lines : []).push({ line: l.line, key: l.key, text: l.text, state: l.state, evidence: String(l.evidence ?? '').trim() || 'The last review gave no evidence.' });
  }
  if (Array.isArray(r.lines)) r.lines.sort((a, b) => a.line - b.line);
  const c = r.changed && typeof r.changed === 'object' ? r.changed : (r.changed = {});
  if (!Array.isArray(c.pullRequests) || !c.pullRequests.length) {
    const prs = (want.children ?? []).flatMap(k => (k.pulls ?? []).filter(p => k.repo ?? want.repo).map(p => ({ repo: k.repo ?? want.repo, number: p.number, title: k.title, ...(p.state === 'done' && p.ended ? { merged: p.ended } : {}) })));
    if (prs.length) c.pullRequests = prs; else if (!Object.keys(c).length && r.kind === 'short') delete r.changed;
  }
}

const NOT_CHECKED = 'Not checked: the report did not say whether this held.';
// The orders the report's constraints leave out, matched on the order's text.
const unsaid = (r, want) => {
  const listed = new Set((Array.isArray(r.constraints) ? r.constraints : []).map(c => c?.text));
  return (want.orders ?? []).filter(o => !listed.has(o.text));
};

// The building time of the header: how long the outcome's runs and its child tickets' runs worked, from each start to its end,
// overlaps counted once (runs side by side are one stretch of building), so it never exceeds the time the outcome took. A run not
// ended counts to now. The report's own runs are left out.
export function buildingMs(db, t) {
  const spans = [t, ...db.children(t.id)].flatMap(x => db.runsOf(x.id)).filter(r => r.job !== REPORT_JOB && r.started != null)
    .map(r => [r.started, r.ended ?? db.now()]).sort((a, b) => a[0] - b[0]);
  let total = 0, end = -Infinity;
  for (const [s, e] of spans) { if (e > end) { total += e - Math.max(s, end); end = e; } }
  return total;
}

// What the engine reads from the board into a report, on save and each time it opens: the Work counts and the building time.
// The done report's Repositories with a lock on a private one (the agreed design): each name the report gives is matched to a
// configured repository by its key, its owner/slug or its slug, and marked `private` from GitHub's answer. A name nothing matches,
// or one GitHub does not answer for, gets no mark. Answers are kept an hour in `seen`, so opening reports asks GitHub rarely.
export async function markPrivate(list, { repos, githubFor, seen = new Map(), now = Date.now() } = {}) {
  if (!Array.isArray(list) || !repos || !githubFor) return list;
  const keyOf = n => {
    const low = String(n).toLowerCase();
    return Object.keys(repos).find(k => k.toLowerCase() === low || repos[k].github?.toLowerCase() === low || repos[k].github?.split('/').pop().toLowerCase() === low);
  };
  const vis = async key => {
    const c = seen.get(key);
    if (c && c.until > now) return c.v;
    let v = null;
    try { v = await githubFor({ repo: key }).visibility?.(); } catch {}
    if (v === 'private' || v === 'public') seen.set(key, { v, until: now + 3600000 });
    return v;
  };
  return Promise.all(list.map(async x => {
    const key = x && typeof x.name === 'string' ? keyOf(x.name) : null, v = key && (await vis(key));
    return v === 'private' || v === 'public' ? { ...x, private: v === 'private' } : x;
  }));
}

export const boardFacts = (db, t, r) => ({ work: workCounts(db, t, r), buildingMs: buildingMs(db, t) });

export function saveAgentReport(db, { run, key, ticket, outputs, step }) {
  const want = outputs.data ?? {};
  const sid = key.slice(run.length + 1);
  const used = () => db.entries(ticket.id, 'instruction').filter(x => x.key.startsWith(`redo:${run}:${sid}:`)).length;
  const r = outputs[step.from ?? 'report']?.report;
  let errors;
  if (!r || typeof r !== 'object' || Array.isArray(r)) errors = ['$.report: missing; give the report as the "report" object of your RESULT line'];
  else if (r.outcome !== ticket.id) errors = [`$.report.outcome: must be ${ticket.id}`];
  else if (want.kind && r.kind !== want.kind) errors = [`$.report.kind: must be ${want.kind} (the outcome is ${want.stage})`];
  else if (r.kind === 'full' && !(r.impact?.length > 0)) errors = ['$.report.impact: a full report gives at least one impact measure'];
  else {
    try {
      mendTexts(r);
      settleLines(db, ticket.id, r);
      fillFacts(r, want);
      // An order the report leaves out is listed as not checked, so the section never drops one.
      if (unsaid(r, want).length) r.constraints = [...(Array.isArray(r.constraints) ? r.constraints : []), ...unsaid(r, want).map(o => ({ text: o.text, result: NOT_CHECKED }))];
      Object.assign(r, boardFacts(db, db.ticket(ticket.id) ?? ticket, r));
      const open = !settled(db.ticket(ticket.id) ?? ticket);
      if (open) {
        // A preview of an open outcome: checked against the same shape, kept for reading, not saved as a report.
        const bad = validate('report', r);
        if (bad.length) throw Object.assign(new Error('the preview does not fit'), { errors: bad });
        db.kvJson(`${PREVIEW}${ticket.id}`, r);
        return { saved: false, preview: true, kind: r.kind };
      }
      db.saveReport(r);
      db.clearAlarm(`report:${ticket.id}`);
      return { saved: true, kind: r.kind };
    } catch (e) {
      if (!e.errors) throw e;
      errors = e.errors.map(x => (typeof x === 'string' ? x : `${x.path}: ${x.message}`));
    }
  }
  if (used() >= (step.maxRedo ?? 1)) {
    db.alarm({ key: `report:${ticket.id}`, ticket: ticket.id, text: `The done report of ${ticket.id} was refused twice and is not saved: ${errors.join('; ').slice(0, 800)}. Run \`outcome-factory report ${ticket.id}\` to write it again.` });
    return { saved: false, errors };
  }
  throw Object.assign(new Error(`the report has the wrong shape: ${errors.join('; ')}`), {
    reask: `The engine refused your report and saved nothing: ${errors.join('; ').slice(0, 4000)}. Fix each reason and send the whole RESULT line again, with the whole report in "report".` });
}
