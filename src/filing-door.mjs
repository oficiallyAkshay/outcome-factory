// The one ticket door (POST /api/filing, `outcome-factory file <plan file>`): a session files a whole outcome with one plan and gets
// a receipt. The plan is the outcome, its Done-when lines, every ticket with its line, repository and blockers, and the fate of each
// other open outcome of its work stream. The filing check (src/filing-check.mjs) runs on the plan as it would be filed, before any
// write: a plan that fails writes nothing and returns each fault. A plan that passes is written through fileChild (src/child.mjs),
// each write under a key made from the plan's key, so the same plan sent again files nothing twice, and a write that fails part way
// is finished, with no copy, by the next run of the same plan. A plan with `into` (an open outcome's id) in place of `outcome` adds its
// tickets to that outcome under the same rules: the outcome's Chat tab files through it (src/chat.mjs).
import { shownOf } from './lanes.mjs';
import { browserFaults, withBrowser } from './browser-field.mjs';
import { createHash } from 'node:crypto';
import { REPAIR_ROLE } from './main-red.mjs';
import { checkFiling } from './filing-check.mjs';
import { fileChild } from './child.mjs';
import { crossingOf, crossingAdvice } from './ring.mjs';
import { headBody, doneSection, lineTitle, addLines, appendLines } from './outcome-file.mjs';
import { coverFaults, writeProofs, writeReasons } from './proof-write.mjs';
import { privateWords, screenText } from './screen.mjs';
import { attachmentRefusal } from './attachment-refusal.mjs';
import { placePlan, bucketOf, candsOf } from './filing-place.mjs';
import { copyRefusal, readCopies } from './audit-copy.mjs';
import { misplacedTickets, misplacedText } from './line-fit.mjs';
import { ended, isGate, isOutcome, isOpenOutcome, holdsAsBlocker } from './board-facts.mjs';

export { isOpenOutcome };

// A fate says what the new outcome does with another open outcome of its work stream: keep (they do not touch), blocks (the new
// outcome waits on it) or waits (it waits on the new outcome). The fix outcome (config filing.alarms.under) takes only keep: it never
// takes an outcome link.
export const FATES = ['keep', 'blocks', 'waits'];
// A plan ticket's optional priority, as the number the tracker takes (Linear's own: 1 is Urgent).
export const PRIORITIES = { urgent: 1, high: 2, medium: 3, low: 4 };
// A plan whose `outcome.parent` is a work ticket (its job is a build, and it sits under an outcome) is filed under that ticket's
// outcome: an outcome under a build changes the build into an outcome in the tracker (2026-12-23). Returns that outcome's id, or null.
export function roundOf(db, id, parentJob = 'review') {
  const t = id ? db.ticket(id) : null, up = t?.parent ? db.ticket(t.parent) : null;
  return t && !isGate(t) && !ended(t) && t.job && t.job !== parentJob && up && isOutcome(db, up, parentJob) ? up.id : null;
}
// The ids the check reads the plan under, before anything has a tracker id.
export const PLAN_OUTCOME = 'plan:outcome';
const planId = key => `plan:${key}`;
const text = x => String(x ?? '').trim();
const closed = ended;
// The open outcome test (src/board-facts.mjs isOpenOutcome) is read by the work stream list (POST /api/filing), the fates and `into`.
// A closed work ticket with an open child is never one: its open child needs no fate, and the receipt names it in a note (checkPlan).
const lineText = l => (typeof l === 'string' ? text(l) : [text(l?.title), text(l?.detail)].filter(Boolean).join('\n'));

// The plan's key: its own `key`, else a hash of the plan, so the same plan is the same filing.
export function planKey(plan) {
  if (text(plan?.key)) return text(plan.key);
  const { key: _k, ...rest } = plan ?? {};
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex').slice(0, 16);
}

// The plan as the tickets it files: the outcome ({ title, body, repo, noRepo, stream, parent }) and each ticket ({ key, title,
// body, repo, line, blockers }) in plan order. into: the open outcome the tickets go under, with no new outcome and no fates.
// The fields a plan knows, at each level: a field outside them is a fault that names it (checkPlan), never dropped in silence.
const KNOWN = { plan: ['key', 'into', 'outcome', 'tickets', 'fates', 'allowOff'], outcome: ['title', 'goal', 'lines', 'proofs', 'reasons', 'stream', 'parent', 'sections'],
  ticket: ['key', 'title', 'body', 'done', 'repo', 'role', 'priority', 'line', 'lineKey', 'blockers', 'browser'], fate: ['outcome', 'fate', 'why'] };
const RESERVED = ['done when', 'other outcomes'];
const unknownIn = (x, known, where) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x).filter(k => !known.includes(k)).map(k => `${where}${k}`) : []);
export function unknownFields(plan) {
  const list = (a, known, where) => (Array.isArray(a) ? a : []).flatMap((x, i) => unknownIn(x, known, `${where}[${i}].`));
  return [...unknownIn(plan, KNOWN.plan, ''), ...unknownIn(plan?.outcome, KNOWN.outcome, 'outcome.'), ...list(plan?.tickets, KNOWN.ticket, 'tickets'), ...list(plan?.fates, KNOWN.fate, 'fates')];
}
export function shapePlan(plan) {
  const into = text(plan?.into) || null;
  const o = plan?.outcome ?? {};
  const lines = (Array.isArray(o.lines) ? o.lines : []).map(lineText).filter(Boolean);
  const tickets = (Array.isArray(plan?.tickets) ? plan.tickets : []).map((t, i) => {
    const done = (Array.isArray(t?.done) ? t.done : []).map(text).filter(Boolean);
    const body = done.length ? `${text(t?.body)}\n\n${doneSection(done)}`.trim() : text(t?.body), browser = t?.browser ?? null;
    return { key: text(t?.key) || `t${i + 1}`, title: text(t?.title), body: browser && typeof browser === 'object' && !Array.isArray(browser) ? withBrowser(body, browser) : body, browser,
      repo: text(t?.repo) || null, role: text(t?.role) || null, priority: t?.priority ?? null, line: Number.isInteger(t?.line) ? t.line : null, lineKey: text(t?.lineKey) || null, blockers: (Array.isArray(t?.blockers) ? t.blockers : []).map(text).filter(Boolean) };
  });
  const repos = [...new Set(tickets.map(t => t.repo).filter(Boolean))];
  const proofs = Array.isArray(o.proofs) ? o.proofs : o.proofs === undefined ? [] : o.proofs; // not a list: named by the check
  const reasons = Array.isArray(o.reasons) ? o.reasons : o.reasons === undefined ? [] : o.reasons; // not a list: named by the check
  const sections = Array.isArray(o.sections) ? o.sections.map(x => ({ title: text(x?.title), text: text(x?.text) })) : o.sections === undefined ? [] : o.sections; // not a list: named by the check
  return { into, goal: text(o.goal), title: text(o.title), body: headBody(o.goal, lines, Array.isArray(sections) ? sections : []), lines, proofs, reasons, sections, stream: text(o.stream) || null, parent: text(o.parent) || null,
    repo: repos.length === 1 ? repos[0] : null, noRepo: repos.length > 1, tickets,
    allowOff: plan?.allowOff === true,
    fates: (into || !Array.isArray(plan?.fates) ? [] : plan.fates).map(f => ({ outcome: text(f?.outcome), fate: text(f?.fate), why: text(f?.why) })) };
}

// The new outcome of a shaped plan as the board would read it, before it has a tracker id.
const planOutcome = (p, parentJob) => ({ id: PLAN_OUTCOME, title: p.title, body: p.body, job: parentJob, parent: p.parent, repo: p.repo, intent: 'open',
  labels: [...(p.stream ? [`stream:${p.stream}`] : []), ...(p.repo ? [`repo:${p.repo}`] : [])] });

// A ticket's tracker team: its stored team, else its id's prefix (OSS-12 is in team OSS).
export const teamOf = t => t?.team ?? /^([A-Za-z][A-Za-z0-9]*)-\d/.exec(String(t?.id ?? ''))?.[1] ?? null;

// The team a plan files in. A plan with `into` or `outcome.parent` keeps that ticket's team. A new outcome with no parent goes to
// the team that holds most of its work stream's open outcomes (closed ones when none is open; the first such team on a tie); a stream with no outcome yet gives
// null, and the tracker then uses the first team of its settings. ctx: streamsFor, inStream and parentJob as checkPlan reads them.
export function planTeam(db, plan, { streamsFor = () => () => null, inStream = () => [], parentJob = 'review' } = {}) {
  const p = shapePlan(plan), held = p.into || roundOf(db, p.parent, parentJob) || p.parent;
  if (held) return teamOf(db.ticket(held));
  const o = planOutcome(p, parentJob);
  return streamTeam(db, streamsFor(o, [])(o)?.id, { inStream, parentJob });
}

// The team that holds most of a work stream's open outcomes (the first such team on a tie). A stream with no open outcome counts its
// closed ones; a stream with no outcome, or no stream, gives null. The one rule of `outcome-factory file` and POST /api/goals.
export function streamTeam(db, stream, { inStream = () => [], parentJob = 'review' } = {}) {
  const open = new Map(), closed = new Map();
  for (const id of stream ? inStream(stream) : []) {
    const t = db.ticket(id), team = isOutcome(db, t, parentJob) ? teamOf(t) : null;
    if (team) { const m = ended(t) ? closed : open; m.set(team, (m.get(team) ?? 0) + 1); }
  }
  const count = open.size ? open : closed;
  let best = null;
  for (const [team, n] of count) if (!best || n > count.get(best)) best = team;
  return best;
}

// The fates as the rows the filing check reads in the outcome's text (src/filing-check.mjs fatesOf), one for each other open outcome of
// the work stream: a keep row, since the plan leaves each one open (a blocks or waits fate is an outcome link beside its row). With
// them the filed outcome passes the check at once.
export const fateRows = (body, fates) => (fates.length ? `${body.trimEnd()}\n\n## Other outcomes\n\n${[...new Set(fates.map(f => f.outcome))].map(id => `- ${id}: keep`).join('\n')}\n` : body);

// The order to file the tickets in: each after the plan tickets it waits on. A ring among them is a fault, never filed.
function order(tickets, fault) {
  const byKey = new Map(tickets.map(t => [t.key, t])), out = [], state = new Map();
  const visit = (t, path) => {
    if (state.get(t.key) === 'done') return;
    if (state.get(t.key) === 'open') { fault(planId(t.key), 'blocker', `waits on itself through ${[...path, t.key].join(' -> ')}`); return; }
    state.set(t.key, 'open');
    for (const b of t.blockers) if (byKey.has(b)) visit(byKey.get(b), [...path, t.key]);
    state.set(t.key, 'done');
    out.push(t);
  };
  for (const t of tickets) visit(t, []);
  return out;
}

// The check of a plan before any write: the filing check on the plan's tickets as they would be filed, and the plan's own rules
// (a ticket with no title, two tickets with one key, a blocker that is no plan ticket and no open ticket, a fate that names no open
// outcome, the private-word screen). Another open outcome of the work stream the plan names no fate for is kept, and its fate row
// says so (defaulted), so the receipt lists each one the plan should perhaps block on or wait on. Every fate is written into the
// outcome's text as a keep row (fateRows). ctx:
//  - streamsFor(outcome, tickets): the streamOf function of the board with those tickets added (src/filing-check.mjs ctx.streamOf).
//  - inStream(stream): the ids placed in that work stream; those that pass isOpenOutcome each need a fate, and the open children of a
//    closed one there are named in a note.
//  - repos, labels, team: as the filing check reads them. screen: the config's screen rules. machines: the config's filing.machines,
//    the machines a typed proof may be read on (src/proof-write.mjs).
// Returns { key, ok, faults, notes, shaped, order }.
export function checkPlan(db, plan, { streamsFor = () => () => null, inStream = () => [], repos = [], labels = null, team = null, screen = {}, parentJob = 'review', defaultJob = 'build', machines, repoInfo, home: fixHome = null, streams = [], browserApps = [], copyFault = null } = {}) {
  const key = planKey(plan), p = shapePlan(plan), extra = [];
  const fault = (ticket, rule, text) => extra.push({ ticket, rule, text });
  const round = roundOf(db, p.parent, parentJob), moved = round ? [{ ticket: PLAN_OUTCOME, rule: 'parent', text: `the parent ${p.parent} is a work ticket: the outcome is filed under its outcome ${round}` }] : [];
  if (round) p.parent = round;
  const filed = db.kv(`filing:${key}:outcome`); // this plan's own outcome, from an earlier send
  const placedBefore = db.kv(`filing:${key}:placed`) === 'yes';
  // The plan as sent: an outcome that only runs a schedule has no ticket of its own, and its lines are its own.
  const scheduled = !p.into && p.lines.length > 0 && p.lines.every((_, i) => p.proofs.some(x => x?.line === i + 1 && x.proof?.watchOnly === true && x.proof?.trigger?.type === 'clock'));
  const sent = { tickets: p.tickets.length, lines: p.lines.length, proofs: Array.isArray(p.proofs) ? p.proofs.length : 0, reasons: Array.isArray(p.reasons) ? p.reasons.length : 0 };
  const explicit = !!p.into;
  // One bucket: an audit's round holds one open fix outcome, and a later plan of that audit goes into it (src/filing-place.mjs). A plan
  // that an earlier send placed there is placed there again. The plan keeps its own new outcome when none is open, and a send of a new
  // outcome of its own (an earlier send made it) is never moved.
  if (!p.into && p.parent && !scheduled && p.tickets.length && (!filed || placedBefore)) {
    const into = placedBefore ? filed : bucketOf(db, p.parent, p.title, parentJob);
    if (into) { p.into = into; p.placed = true; p.fates = []; }
  }
  const home0 = p.into ? db.ticket(p.into) : null;
  const homeOpen = !!home0 && isOpenOutcome(db, home0, parentJob);
  if (explicit && !sent.lines && (sent.proofs || sent.reasons)) fault(PLAN_OUTCOME, 'proof', 'a plan with into and no lines adds tickets only: give proofs and reasons with the lines they belong to, or on the outcome that holds the lines');
  // The copy check, before any write: each ticket that another ticket of its repository (open, or finished since the audit started)
  // already covers is not filed, each line an open line of the outcome already says is not added. A check that cannot run files nothing.
  if (!scheduled && (!p.into || homeOpen)) {
    try {
      if (copyFault) throw copyFault;
      const owned = new Set((filed ? db.entries(filed, 'made') : []).map(e => e.key));
      placePlan(db, p, { home: homeOpen ? home0 : null, key, round: p.parent ?? null, owned, parentJob });
      if (!homeOpen && p.covered.length) {
        // A new outcome that lost tickets to copies is written for the tickets that stay.
        p.body = headBody(p.goal, p.lines, Array.isArray(p.sections) ? p.sections : []);
        const repos = [...new Set(p.tickets.map(t => t.repo).filter(Boolean))];
        p.repo = repos.length === 1 ? repos[0] : null; p.noRepo = repos.length > 1;
      }
    } catch (e) { fault(PLAN_OUTCOME, 'copy-check', copyRefusal(e)); }
  }
  // A proof is a typed record on its line (outcome.proofs: [{ line, proof }]), checked by the one proof writer's rule.
  // Each new line gives a proof or a reason (src/proof-write.mjs coverFaults); the lines of an outcome that exists keep their own.
  const lineRows = p.lines.map((text, i) => ({ line: i + 1, text }));
  for (const f of coverFaults(p.proofs, p.reasons, lineRows, { machines, repoInfo })) fault(PLAN_OUTCOME, 'proof', f);
  for (const f of unknownFields(plan)) fault(PLAN_OUTCOME, 'plan', `has the field "${f}", which the filing does not know: nothing is filed. Known fields: ${KNOWN.plan.join(', ')}; outcome: ${KNOWN.outcome.join(', ')}`);
  for (const t of [{ id: PLAN_OUTCOME, parts: [p.title, p.body, p.sections] }, ...p.tickets.map(x => ({ id: planId(x.key), parts: [x.title, x.body] }))]) {
    const why = attachmentRefusal(...t.parts);
    if (why) fault(t.id, 'attachment', why);
  }
  if (!Array.isArray(p.sections)) fault(PLAN_OUTCOME, 'plan', 'outcome.sections is not a list of { title, text }');
  else {
    if (p.into && p.sections.length) fault(PLAN_OUTCOME, 'plan', 'a plan with into adds tickets only: give sections on the outcome that holds the lines');
    for (const [i, x] of p.sections.entries()) {
      if (!x.title || !x.text) fault(PLAN_OUTCOME, 'plan', `section ${i + 1} needs a title and a text`);
      else if (RESERVED.includes(x.title.toLowerCase())) fault(PLAN_OUTCOME, 'plan', `section "${x.title}" is written by the filing itself: name it otherwise`);
    }
  }
  // An outcome that only runs a schedule has no ticket of its own: its clock makes them. Every line then holds a watch-only proof on a
  // clock, and the fates name what it waits for (the wait is part of the one write that makes the outcome).
  if (!sent.tickets && !scheduled) fault(PLAN_OUTCOME, 'plan', 'the plan has no ticket: an outcome with no ticket gives every line a watch-only proof on a clock (docs/filing.md, "An outcome that only runs a schedule")');
  const keys = new Set();
  for (const t of p.tickets) {
    if (keys.has(t.key)) fault(planId(t.key), 'plan', `two tickets have the key ${t.key}`);
    keys.add(t.key);
    if (!t.title) fault(planId(t.key), 'plan', 'has no title');
    // A ticket's browser object: a name the settings lack, or a change with no method or path, is refused with the known names.
    if (t.browser !== null) for (const f of browserFaults(t.browser, browserApps)) fault(planId(t.key), 'browser', f);
    if (t.role && t.role !== REPAIR_ROLE) fault(planId(t.key), 'plan', `has the role "${t.role}": a plan ticket may take only the role ${REPAIR_ROLE}`);
    if (t.priority !== null && !Object.hasOwn(PRIORITIES, t.priority)) fault(planId(t.key), 'plan', `has the priority ${JSON.stringify(t.priority)}: give one of ${Object.keys(PRIORITIES).join(', ')}`);
    for (const b of t.blockers) {
      const known = db.ticket(b);
      if (!keys.has(b) && !p.tickets.some(x => x.key === b) && !holdsAsBlocker(known, db))
        fault(planId(t.key), 'blocker', `waits on ${b}, which is no ticket of the plan and no open ticket`);
    }
  }
  // The parent holds the new outcome: it must be an open ticket, since nothing here opens a closed one again, and no question.
  const above = p.parent && db.ticket(p.parent);
  if (p.parent && !above) fault(PLAN_OUTCOME, 'plan', `the parent ${p.parent} is no ticket`);
  else if (above && (closed(above) || isGate(above))) fault(PLAN_OUTCOME, 'plan', `the parent ${p.parent} is ${isGate(above) ? 'a question, not work' : 'closed'}: file under an open outcome, or with no parent`);
  const home = p.into && db.ticket(p.into);
  if (p.into && !isOpenOutcome(db, home, parentJob)) fault(p.into, 'plan', `${p.into} is no open outcome`);
  // Into an open outcome a ticket names its line by key: a line that is another than its key or its title names is refused with the line it fits.
  if (home && isOpenOutcome(db, home, parentJob)) {
    for (const t of p.tickets) if (t.line == null && t.lineKey) t.line = db.lines(home.id).find(l => l.key === t.lineKey)?.line ?? null;
    const fresh = p.lines.map((text, i) => ({ line: (p.base ?? db.lines(home.id).length) + i + 1, key: null, text: lineTitle(text) }));
    for (const m of misplacedTickets([...db.lines(home.id).filter(l => l.state !== 'met').map(l => ({ ...l, text: lineTitle(l.text) })), ...fresh], p.tickets)) fault(planId(m.ticket), 'line', misplacedText(m));
  }
  // An outcome that takes new lines is read with them added, so a ticket may serve one.
  const outcome = home ? (p.lines.length ? { ...home, body: appendLines(home.body, p.lines) } : home) : planOutcome(p, parentJob);
  const tickets = p.tickets.map(t => ({ id: planId(t.key), title: t.title, body: t.body, job: defaultJob, parent: outcome.id, outcome: outcome.id,
    repo: t.repo, ...(t.role ? { roles: [t.role] } : {}), labels: t.repo ? [`repo:${t.repo}`] : [], line: t.line, intent: 'open', blockers: t.blockers }));
  const streamOf = streamsFor(outcome, tickets);
  // The outcome's work stream (or the one of `into`) that is off would never run what is filed there: refused before any write, unless
  // the plan files there on purpose (`allowOff`, `outcome-factory file --allow-off`).
  const homeStream = streamOf(outcome);
  if (homeStream?.mode === 'off' && !p.allowOff) {
    const live = streams.filter(l => l.mode !== 'off').map(shownOf);
    fault(p.into ?? PLAN_OUTCOME, 'stream-off', `work stream ${shownOf(homeStream)} is off: nothing filed there would run. Live work streams: ${live.length ? live.join(', ') : 'none'}. Name one of them, or file there on purpose with allowOff (outcome-factory file --allow-off)`);
  }
  // A plan ticket that waits on an open ticket under another outcome is refused: the outcomes link instead (src/ring.mjs crossingOf).
  const every = [...db.tickets().filter(x => x.id !== outcome.id), outcome, ...tickets], crossing = (w, b) => crossingOf(every, w, b, x => x.id === outcome.id);
  // Into an open outcome: its own filing faults are not this plan's, so only the faults of the plan's tickets count.
  const all = p.nothing ? { faults: [], notes: [] } : checkFiling(outcome, home ? [...db.children(home.id), ...tickets] : tickets, { streamOf, repos, labels, team, crossing, home: fixHome, board: every,
    rows: scheduled ? p.proofs.map(x => ({ line: x.line, proof: x.proof })) : [] });
  const mine = new Set(tickets.map(t => t.id));
  const checked = home ? { faults: all.faults.filter(f => mine.has(f.ticket)), notes: all.notes.filter(n => mine.has(n.ticket)) } : all;
  // The fates: each named fate names an open outcome; another open outcome of the work stream with none is kept (defaulted).
  const stream = home ? null : streamOf(outcome)?.id ?? null, fated = new Map();
  for (const f of p.fates) {
    const t = db.ticket(f.outcome);
    if (!FATES.includes(f.fate)) fault(PLAN_OUTCOME, 'fate', `the fate of ${f.outcome || '(no outcome)'} is "${f.fate}": give one of ${FATES.join(', ')}`);
    else if (!isOpenOutcome(db, t, parentJob)) fault(PLAN_OUTCOME, 'fate', `${f.outcome || '(no outcome)'} is no open outcome`);
    else if (fixHome && f.outcome === fixHome && f.fate !== 'keep') fault(PLAN_OUTCOME, 'fate', `the fate of ${f.outcome} is "${f.fate}": ${crossingAdvice({ waiter: PLAN_OUTCOME, blocker: f.outcome }, fixHome)}`);
    else fated.set(f.outcome, f.fate);
  }
  const seen = [];
  for (const id of stream ? inStream(stream) : []) {
    const t = db.ticket(id);
    if (isOpenOutcome(db, t, parentJob)) { if (!fated.has(id) && id !== p.parent && id !== filed) p.fates.push({ outcome: id, fate: 'keep', why: 'the plan names no fate', defaulted: true }); }
    else if (t && closed(t)) for (const c of db.children(id)) if (!isGate(c) && !closed(c))
      seen.push({ ticket: c.id, rule: 'fate', text: `${c.id} is open under ${id}, which is closed: it needs no fate, read it` });
  }
  p.body = fateRows(p.body, p.fates.filter(f => f.defaulted || fated.has(f.outcome)));
  const ordered = order(p.tickets, fault);
  // One screen over every text the filing writes; the owner's own tracker (screen.tracker false) is not screened.
  if (screen?.tracker !== false) {
    const hits = screenText(Object.fromEntries([...(home ? [] : [['outcome', `${p.title}\n${p.body}`]]), ...p.tickets.map(t => [planId(t.key), `${t.title}\n${t.body}`])]), privateWords(screen));
    for (const h of hits.flatMap(s => s.lines)) fault(h.path === 'outcome' ? PLAN_OUTCOME : h.path, 'screen', 'holds a word of the private word list');
  }
  const faults = [...checked.faults, ...extra];
  return { key, ok: !faults.length, faults, notes: [...moved, ...checked.notes, ...seen], shaped: p, order: ordered };
}

// The receipt: each row of the plan as done or not done, each ticket's id, the outcome's team, and what the first ticket waits on.
function receipt(key, p, got, error = null, db = null) {
  const id = k => got.tickets.get(k) ?? null;
  const waitsOn = t => [...t.blockers.map(b => id(b) ?? (p.tickets.some(x => x.key === b) ? null : b)).filter(Boolean),
    ...p.fates.filter(f => f.fate === 'blocks').map(f => f.outcome)];
  const team = got.outcome ? teamOf(db?.ticket(got.outcome) ?? { id: got.outcome }) : null;
  const rows = [
    ...(p.nothing && !got.outcome ? [] : [{ row: 'outcome', title: p.title, id: got.outcome, done: !!got.outcome, ...(team ? { team } : {}) }]),
    ...(p.covered ?? []).map(c => ({ row: 'ticket', key: c.key, title: c.title, line: null, repo: c.repo, id: c.id ?? id(c.by), done: true, covered: true, waitsOn: [] })),
    ...p.tickets.map(t => ({ row: 'ticket', key: t.key, title: t.title, line: t.line, repo: t.repo, id: id(t.key), done: !!id(t.key), waitsOn: waitsOn(t),
      ...(t.priority ? { priority: t.priority, prioritySet: got.priority.get(t.key) === true } : {}) })),
    ...p.fates.map(f => ({ row: 'fate', outcome: f.outcome, fate: f.fate, done: got.fates.has(f.outcome), ...(f.defaulted ? { defaulted: true } : {}) })),
  ];
  const first = p.tickets[0];
  const reasons = (Array.isArray(p.reasons) ? p.reasons : []).filter(r => Number.isInteger(r?.line)).map(r => ({ line: r.line, title: String(p.lines[r.line - 1] ?? '').split('\n')[0], reason: String(r.reason ?? '').trim() }));
  return { key, outcome: got.outcome, ok: !error && rows.every(r => r.done), rows, ...(p.repeated?.length ? { repeated: p.repeated } : {}), ...(reasons.length ? { reasons } : {}),
    first: first ? { key: first.key, id: id(first.key), waitsOn: waitsOn(first) } : null, ...(error ? { error } : {}) };
}

// File a plan: the check first (a fault writes nothing), then the outcome, its tickets in blocker order, and the fates. A tracker
// error part way returns the receipt so far with `error`; the same plan sent again finishes it.
// Returns { status: 'refused' | 'filed' | 'partial', faults, notes, receipt }.
// Read, before the check, each pair of tickets the copy check will compare (src/audit-copy.mjs readCopies), with the engine's cheap model
// call (adapters.agent.complete). Returns the fault that stops the read, or null: the check then files nothing and says why.
export async function readPlanCopies(db, adapters, plan, { parentJob = 'review' } = {}) {
  try {
    const p = shapePlan(plan);
    if (!p.tickets.length || (p.lines.length > 0 && p.lines.every((_, i) => p.proofs?.some?.(x => x?.line === i + 1 && x.proof?.watchOnly === true && x.proof?.trigger?.type === 'clock')))) return null;
    const key = planKey(plan), filed = db.kv(`filing:${key}:outcome`), owned = new Set((filed ? db.entries(filed, 'made') : []).map(e => e.key));
    const complete = adapters.agent?.complete;
    await readCopies(db, complete && (q => complete.call(adapters.agent, q)), candsOf(p), { round: roundOf(db, p.parent, parentJob) ?? p.parent ?? null, parentJob, keep: c => owned.has(`filing:${key}:${c.key}`) });
    return null;
  } catch (e) { return e; }
}

export async function fileFiling(db, adapters, plan, ctx = {}) {
  const tracker = adapters.tracker;
  const copyFault = await readPlanCopies(db, adapters, plan, { parentJob: ctx.parentJob ?? tracker?.parentJob ?? 'review' });
  const c = checkPlan(db, plan, { ...ctx, copyFault, parentJob: ctx.parentJob ?? tracker?.parentJob ?? 'review', defaultJob: tracker?.defaultJob ?? 'build' });
  const got = { outcome: null, tickets: new Map(), fates: new Set(), priority: new Map() };
  if (!c.ok) return { status: 'refused', faults: c.faults, notes: c.notes, receipt: receipt(c.key, c.shaped, got) };
  const p = c.shaped, K = `filing:${c.key}`;
  const covers = [...(p.covered ?? []).map(x => ({ ticket: `plan:${x.key}`, rule: 'copy', text: `not filed: ${x.id ?? 'an earlier ticket of this plan'} already covers "${x.title}"` })),
    ...(p.repeated ?? []).map(x => ({ ticket: 'plan:outcome', rule: 'repeat', text: `line ${x.planLine} ("${x.text}") is line ${x.line} of ${p.into}: not added again` }))];
  c.notes = [...c.notes, ...covers];
  if (p.nothing && !p.into) return { status: 'filed', faults: [], notes: c.notes, receipt: receipt(c.key, p, got, null, db) }; // every ticket is a copy: nothing is written
  try {
    // The outcome. With no parent there is no ticket to hold its 'made' record, so the engine's own record holds it.
    got.outcome = p.into ?? db.kv(`${K}:outcome`) ?? await fileChild(db, adapters, p.parent, { key: `${K}:outcome`, title: p.title, body: p.body, job: tracker?.parentJob ?? 'review',
      ...(p.repo ? { repo: p.repo } : {}), ...(p.noRepo ? { noRepo: true } : {}), ...(p.stream ? { stream: p.stream } : {}),
      ...(!p.parent && ctx.teamFrom ? { teamFrom: ctx.teamFrom } : {}), blockers: p.fates.filter(f => f.fate === 'blocks').map(f => f.outcome), session: true });
    db.kv(`${K}:outcome`, got.outcome);
    if (p.placed) db.kv(`${K}:placed`, 'yes');
    // The new lines of a plan that goes into an open outcome are added to its text first; they follow the lines it holds.
    if (p.into && p.lines.length) await addLines(db, adapters, got.outcome, p.lines);
    // Its typed proofs, through the one proof writer: a line that holds a proof already (an earlier send) keeps it.
    const lines = db.lines(got.outcome), base = p.into ? p.base : 0, todo = p.proofs.map(x => ({ ...x, line: x.line + base })).filter(x => !lines.find(l => l.line === x.line)?.proof);
    if (todo.length) writeProofs(db, got.outcome, todo, { machines: ctx.machines, repoInfo: ctx.repoInfo });
    if (p.into) writeReasons(db, got.outcome, (Array.isArray(p.reasons) ? p.reasons : []).map(r => ({ ...r, line: r.line + base })), lines.map(l => l.text));
    else writeReasons(db, got.outcome, p.reasons, p.lines);
    for (const t of c.order) {
      const blockers = t.blockers.map(b => got.tickets.get(b) ?? b);
      // The priority goes in the one write that makes the ticket; a tracker with none of its own files it without (the receipt says so).
      const set = !!t.priority && tracker?.setsPriority === true;
      got.tickets.set(t.key, await fileChild(db, adapters, got.outcome, { key: `${K}:${t.key}`, title: t.title, body: t.body, repo: t.repo, ...(t.role ? { roles: [t.role] } : {}), ...(set ? { priority: PRIORITIES[t.priority] } : {}), line: t.line, blockers, job: tracker?.defaultJob ?? 'build', session: true }));
      if (set) got.priority.set(t.key, true);
    }
    for (const f of p.fates) {
      if (f.fate === 'waits' && !db.ticket(f.outcome)?.blockers?.includes(got.outcome)) await tracker.block(got.outcome, f.outcome);
      got.fates.add(f.outcome);
    }
  } catch (e) {
    return { status: 'partial', faults: e.faults ?? [], notes: c.notes, receipt: receipt(c.key, p, got, String(e.message ?? e).slice(0, 300), db) };
  }
  return { status: 'filed', faults: [], notes: c.notes, receipt: receipt(c.key, p, got, null, db) };
}

// The receipt as lines a person reads (`outcome-factory file`).
export function receiptText({ faults = [], notes = [], receipt: r }) {
  const out = [];
  for (const f of faults) out.push(`fault ${f.ticket}: ${f.text}`);
  for (const n of notes) out.push(`note ${n.ticket}: ${n.text}`);
  for (const row of r.rows) {
    const mark = row.done ? 'done' : 'not done';
    if (row.row === 'outcome') out.push(`${mark}  outcome ${row.id ?? '-'}${row.team ? `  team ${row.team}` : ''}  ${row.title}`);
    else if (row.covered) out.push(`covered  ticket ${row.id ?? '-'}  ${row.title}  (already filed: nothing new is written)`);
    else if (row.row === 'ticket') out.push(`${mark}  ticket ${row.id ?? '-'}  line ${row.line ?? '-'}  ${row.repo ?? '-'}  ${row.title}${row.waitsOn.length ? `  (waits on ${row.waitsOn.join(', ')})` : ''}${row.priority ? (row.prioritySet ? `  priority ${row.priority}` : `  priority ${row.priority} not set: the tracker has no priority`) : ''}`);
    else out.push(`${mark}  fate ${row.outcome} ${row.fate}${row.defaulted ? ' (by default: the plan names no fate)' : ''}`);
  }
  for (const x of r.repeated ?? []) out.push(`repeated  line ${x.planLine}  ${x.text}  is line ${x.line} of the outcome: not added again`);
  for (const x of r.reasons ?? []) out.push(`reason  line ${x.line}  ${x.title}  filed with a reason, no proof: ${x.reason}`);
  if (r.first) out.push(`first ticket ${r.first.id ?? r.first.key} waits on ${r.first.waitsOn.length ? r.first.waitsOn.join(', ') : 'nothing'}`);
  if (r.error) out.push(`stopped: ${r.error}. Send the same plan again to finish it.`);
  return out.join('\n');
}
