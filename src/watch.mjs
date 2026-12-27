// The outcome watch. A review may answer a Done-when line with `wait`: the value is not there yet, and the line is looked at
// again later. The line stores its next look, its wake events and its date; between looks the router holds the outcome (no slot,
// no agent). The look at the date that still finds a line at wait asks the owner once: watch 30 more days, or stop watching.
import { DEFAULT_POLICY } from './policy.mjs';
import { ruling, raise, titleBody } from './questions.mjs';
import { dueOf as dateOf, heldUntil } from './due.mjs';
import { fileChild } from './child.mjs';
import { writeFix, rawBelow } from './fixes.mjs';
import { afterFault } from './after.mjs';
import { proofFaults, faultText, judgedTargetFault } from './proof-typed.mjs';
import { holdsNoWork, ticketOver } from './stage.mjs';
import { DAY } from './time.mjs';

// waived and dropped: the owner's earlier answer settles the line with no check (ownerAnswerFaults); the line is stored met with `settled`.
export const SETTLED = ['waived', 'dropped'];
export const RESULTS = ['met', 'wait', 'not met', ...SETTLED];
export const WATCH_MORE = 'Watch 30 more days', WATCH_STOP = 'Stop watching', WATCH_KEEP = 'Keep watching';
export const FIX_IT = 'Fix it', SKIP = 'Skip';
// The role of a revert ticket: it merges without the owner's yes (src/steps.mjs ownerYes; owner, 2026-12-11).
export const REVERT = 'revert';
export const lookKey = (outcome, run = '') => `look:${outcome}:${run}`;

// A line's date (ms): see due.mjs; the days past storing default to the policy's watchDays.
export const dueOf = (text, stored, days = DEFAULT_POLICY.watchDays) => dateOf(text, stored, days);

const wakeOk = w => !!w && typeof w === 'object' && !Array.isArray(w) && Array.isArray(w.events) && w.events.length > 0
  && w.events.every(e => typeof e === 'string' && e) && (w.ticket === undefined || (typeof w.ticket === 'string' && !!w.ticket));

// An optional field of a line entry that is empty (null, empty text or an empty list) reads as not given, and nothing is refused for it
// (live, 2026-12-23: two lines that waited on a date and a ticket gave "waits": [] and the owner was asked after the tries ran out).
const blank = v => v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
export const withoutEmpty = l => {
  if (!l || typeof l !== 'object') return l;
  const out = { ...l };
  for (const k of ['waits', 'afterRow', 'addProof', 'wakeOn']) if (k in out && blank(out[k])) delete out[k];
  return out;
};

// The faults of a review's answer shape, one plain sentence each; empty when it holds. A line answers with `result` (met, wait or
// not met); a wait also gives the minutes to its next look, the value now and the method.
// A line not met may give "waits": the other lines of the outcome it waits on (count: how many it has), or "owner". A review judges
// work only: its entries for lines with a proof are left out before this check (src/steps.mjs applyReview), and it gives no readings.
// An "addProof" is a typed proof the one writer takes (src/proof-typed.mjs proofFaults; machines: the engine's filing.machines).
// An "afterRow" (the keys of the lines it depends on) must name other lines of the outcome (`lines`: its stored lines) and close no ring;
// one on a line that already has an After row is left out, never sent back.
export function shapeFaults(r, count = Infinity, lines = [], { machines } = {}) {
  const out = [];
  for (const [i, given] of (r.lines ?? []).entries()) {
    const l = withoutEmpty(given);
    const at = `line entry ${i + 1}${Number.isInteger(l?.line) ? ` (line ${l.line})` : ''}`;
    const other = n => Number.isInteger(n) && n >= 1 && n <= count && n !== l?.line;
    if (l?.waits !== undefined && l.waits !== 'owner' && !(Array.isArray(l.waits) && l.waits.length && l.waits.every(other)))
      out.push(`${at} has "waits" ${JSON.stringify(l.waits)}: give the numbers of the other lines it waits on, or "owner"`);
    if (l?.addProof !== undefined) { const f = proofFaults(l.addProof, { machines: machines?.length ? machines : undefined, select: true }); if (f.length) out.push(`${at} has an "addProof" that is refused: ${faultText(f)}`); else if (judgedTargetFault(l.addProof)) out.push(`${at} has an "addProof" that is refused: ${judgedTargetFault(l.addProof)}`); }
    if (l?.afterRow !== undefined && !lines.find(x => x.line === l?.line)?.after) { const why = typeof l.afterRow === 'string' || Array.isArray(l.afterRow) ? afterFault(lines, l.line, l.afterRow) : 'it is not text'; if (why) out.push(`${at} has an "afterRow" that cannot be written: ${why}`); }
    if (l?.result === undefined) { out.push(`${at} has no "result": give met, wait or not met`); continue; }
    if (!RESULTS.includes(l.result)) { out.push(`${at} has "result" ${JSON.stringify(l.result)}: give met, wait or not met`); continue; }
    if (SETTLED.includes(l.result) && !(typeof l.answer?.ticket === 'string' && l.answer.ticket && Number.isInteger(l.answer.round)))
      out.push(`${at} is ${l.result} with no "answer": give {"ticket":"<id>","round":<n>}, the owner's answer that ${l.result === 'waived' ? 'waived its check' : 'dropped it'}`);
    if (l.result !== 'wait') continue;
    if (!(typeof l.next === 'number' && l.next > 0)) out.push(`${at} waits with no "next": the minutes until the next look`);
    if (l.value == null || l.value === '') out.push(`${at} waits with no "value": what you measured now`);
    if (typeof l.method !== 'string' || !l.method.trim()) out.push(`${at} waits with no "method": how you measured, so the next look counts the same way`);
    if (l.wakeOn !== undefined && !wakeOk(l.wakeOn)) out.push(`${at} has a "wakeOn" that is not {"events":["<event type>"],"ticket":"<id>"} (ticket optional)`);
  }
  // A line with a proof waits for its proof check: a wait on it alone is a wait.
  if (r.verdict === 'wait' && !(r.lines ?? []).some(l => l?.result === 'wait') && !lines.some(l => l.proof && l.state !== 'met')) out.push('the verdict is wait, but no line has "result": "wait"');
  if (r.seen !== undefined && !Array.isArray(r.seen)) out.push('"seen" is not a list of findings');
  for (const [i, f] of (Array.isArray(r.seen) ? r.seen : []).entries()) {
    if (typeof f?.fingerprint !== 'string' || !f.fingerprint.trim()) out.push(`finding ${i + 1} has no "fingerprint": the same short id on each look that sees it`);
    if (!Number.isFinite(f?.measure)) out.push(`finding ${i + 1} has a "measure" that is not a number: give how large it is now, as a number`);
    if (f?.holdsFix !== undefined && typeof f.holdsFix !== 'boolean') out.push(`finding ${i + 1} has a "holdsFix" that is not true or false`);
  }
  if (r.fixOutcome !== undefined && (typeof r.fixOutcome !== 'string' || !r.fixOutcome.trim())) out.push('"fixOutcome" is not the id of an outcome');
  return out;
}

// The findings of a look (`seen`: { fingerprint, measure, title, detail, state, impact? }, where state is the version or state it was
// seen on and impact the real { installs, events } so far).
// Each is kept per outcome by its fingerprint, the stable id a look gives the same finding each time (the model is the hidden marker
// of Ensemble's usage triage). Its state: new (not asked yet), asked, fixing (its fix ticket is open), fixed, skipped or dropped.
export const FINDING_STATES = ['new', 'asked', 'fixing', 'fixed', 'skipped', 'dropped'];
const version = s => (typeof s === 'string' && /^v?\d+(\.\d+)*$/.test(s.trim()) ? s.trim().replace(/^v/, '').split('.').map(Number) : null);

// Whether a state holds the fix shipped in `fixedIn`: two versions compare by number (1.10 holds 1.9), any other name only by being the same.
export function containsFix(state, fixedIn) {
  if (state == null || fixedIn == null) return false;
  const a = version(state), b = version(fixedIn);
  if (!a || !b) return String(state) === String(fixedIn);
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

// Keep a look's findings and return the fingerprints due a question: a new one, a fixed one seen on a state that holds the fix,
// a skipped one whose group is at twice its measure at the skip, or, when it has an impact, at twice its installs or twice its events
// at the skip. One asked, fixing or dropped is never due, however many looks see it.
// A look may give each finding its root problem (`group`, a short key, with its likely `cause`); one question and one fix cover a group.
// Each fixed one seen on a state that holds its fix is pushed to `reverts` ({ fingerprint, fix, fixedIn, state }): its fix did not
// work. A fix that covers several findings is not reverted for one of them: that finding goes back to new with no group, to be grouped again.
// A finding with no cause place (no file and function) of an engine or Mac app fault kind: such a kind comes from more than one cause, so
// a fix aimed at another cause says nothing about this one, and the fix is never reverted for it.
const unplaced = (f, was) => /^(engine|app)_fault:[a-z_]+(~[a-z0-9_-]+)?$/.test(String(f.fingerprint)) && !textOf(f.cause) && !textOf(was?.cause);
export function recordFindings(db, outcome, seen, { contains = containsFix, reverts = [], stillSeen = [] } = {}) {
  return db.tx(() => {
    const rows = db.findings(outcome), old = new Map(rows.map(f => [f.fingerprint, f])), due = [];
    const shared = fix => rows.filter(x => x.fix === fix).length > 1;
    for (const f of seen) {
      // The first classed report of a finding takes over its state, fix and skip from the finding of the reports before it.
      const took = !old.has(f.fingerprint) && f.was && f.was !== f.fingerprint ? f.was : null;
      const was = old.get(f.fingerprint) ?? (took ? old.get(took) : undefined);
      // A look may judge itself whether its state holds the fix (`holdsFix`, from the fix's commit it was given); else the states compare.
      const holds = was?.state === 'fixed' && (typeof f.holdsFix === 'boolean' ? f.holdsFix : contains(f.state, was.fixedIn));
      const regroup = holds && !!was.fix && shared(was.fix);
      const noPlace = holds && !!was.fix && !regroup && unplaced(f, was);
      if (noPlace) stillSeen.push({ fingerprint: f.fingerprint, fix: was.fix, fixedIn: was.fixedIn, state: f.state ?? null });
      if (holds && was.fix && !regroup && !noPlace) reverts.push({ fingerprint: f.fingerprint, fix: was.fix, fixedIn: was.fixedIn, state: f.state ?? null });
      if (regroup) db.addEntry({ ticket: outcome, kind: 'note', key: `regroup:${outcome}:${f.fingerprint}:${was.fix}`, body: { text: `${f.fingerprint} still shows on ${f.state ?? 'a state'} that holds the fix ${was.fix}, which covers several findings: the fix stays, and ${f.fingerprint} is grouped again.` } });
      const impact = impactOf(f.impact), back = was && holds && !noPlace;
      const state = !was || back ? 'new' : was.state;
      const kept = back || !was ? {} : { skipMeasure: was.skipMeasure, skipImpact: was.skipImpact, fix: was.fix, fixedIn: was.fixedIn };
      const grp = regroup ? null : textOf(f.group) ?? was?.grp ?? null, cause = regroup ? null : textOf(f.cause) ?? was?.cause ?? null;
      const root = regroup ? null : was?.root ?? null;
      db.putFinding(outcome, { fingerprint: f.fingerprint, title: f.title ?? was?.title, detail: f.detail ?? was?.detail, measure: f.measure, seen: f.state ?? null, state, ...kept, looks: (was?.looks ?? 0) + 1, impact: impact ?? was?.impact ?? null, grp, cause, root });
      if (took && was) db.dropFinding(outcome, took);
      if (state === 'new') due.push(f.fingerprint);
    }
    // A skip is kept per finding and comes back when its group, seen on this look, is at twice its size at the skip.
    const now = db.findings(outcome), looked = new Set(seen.map(f => f.fingerprint));
    for (const [, fs] of groupsOf(now)) {
      if (!fs.some(x => looked.has(x.fingerprint))) continue;
      const t = totalOf(fs);
      for (const x of fs.filter(y => y.state === 'skipped' && grew(t.measure, t.impact, y))) {
        db.putFinding(outcome, { ...x, state: 'new', skipMeasure: null, skipImpact: null });
        due.push(x.fingerprint);
      }
    }
    return [...new Set(due)];
  });
}

// `ids`: the installs by id, so a group counts each install once (src/posthog-watch.mjs gives them).
const IDS = 1000;
const impactOf = i => (Number.isFinite(i?.installs) && Number.isFinite(i?.events) ? { installs: i.installs, events: i.events, ...(Number.isFinite(i.tests) ? { tests: i.tests } : {}),
  ...(Array.isArray(i.ids) ? { ids: i.ids.filter(x => typeof x === 'string').slice(0, IDS) } : {}) } : null);
const twice = (now, at) => now >= 2 * at && now > at;
// A skipped finding comes back at twice its installs or its events at the skip; one skipped with no impact, at twice its measure.
const grew = (measure, impact, was) => (was.skipImpact && impact
  ? twice(impact.installs, was.skipImpact.installs) || twice(impact.events, was.skipImpact.events)
  : was.skipMeasure != null && measure >= 2 * was.skipMeasure);
const textOf = v => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 500) : null);
// A finding's root problem: the group a look gave it, else its own fingerprint.
export const groupOf = f => f.grp || f.fingerprint;
export function groupsOf(findings) {
  const m = new Map();
  for (const f of findings) (m.get(groupOf(f)) ?? m.set(groupOf(f), []).get(groupOf(f))).push(f);
  return m;
}
// A finding of test events only: no real event, some test events. It asks nothing.
export const testOnly = f => !!f?.impact && f.impact.events === 0 && f.impact.tests > 0;
// A group's size: its measure and, when every finding has one, its installs and events. An install is counted once across the group
// when every finding names its installs (`ids`); else the installs are summed, and one install can count twice.
export function totalOf(fs) {
  const all = fs.every(f => f.impact), sum = k => fs.reduce((n, f) => n + (f.impact?.[k] ?? 0), 0);
  const installs = fs.every(f => Array.isArray(f.impact?.ids)) ? new Set(fs.flatMap(f => f.impact.ids)).size : sum('installs');
  return { measure: fs.reduce((n, f) => n + (f.measure ?? 0), 0), impact: all && fs.length ? { installs, events: sum('events') } : null };
}

// ---- The words of a watch question --------------------------------------------------------------------------------------
// Every watch question, of one report or many, reads:
//   Report: 10 slow reports, 15 events, 1 install
//   You feel: the menu bar app stops responding
//   Cause (likely): the 5-second refresh does all its work on the thread that draws the screen
//   Fix: do that work in the background
// under a title that says what the user feels. The cause is known, likely or unknown; with an unknown cause the fix says what to
// record so the next report names it, never a repair. The grouping look gives these (its `root`); a finding it did not reach reads
// as unknown. The raw reports go apart (`reports`), folded away.
export const CONFIDENCE = ['known', 'likely', 'unknown'];
const RECORD = 'record the file and function where it happens, so the next report names the cause';
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const kindOf = f => /^Fault kind: (.+?)\.?$/m.exec(f.detail ?? '')?.[1] ?? null;
const lower = s => s.charAt(0).toLowerCase() + s.slice(1);
const sentence = s => String(s).trim().replace(/\.$/, '');
export function rootOf(fs) {
  const with_ = fs.find(f => f.root) ?? fs.find(f => f.cause) ?? fs[0];
  const r = with_?.root ?? {}, cause = textOf(with_?.cause);
  const confidence = cause && CONFIDENCE.includes(r.confidence) ? r.confidence : cause ? 'likely' : 'unknown';
  const fix = textOf(r.fix);
  return { title: textOf(r.title), felt: textOf(r.felt), cause: confidence === 'unknown' ? null : cause, confidence,
    // An unknown cause has no repair: its fix records what the next report must name.
    fix: confidence === 'unknown' ? (fix && /^record\b/i.test(fix) ? fix : RECORD) : fix };
}
export function questionOf(fs) {
  const t = totalOf(fs), r = rootOf(fs), [first] = fs, kinds = new Set(fs.map(kindOf)), kind = kinds.size === 1 ? [...kinds][0] : null;
  const report = [plural(fs.length, kind ? `${kind} report` : 'report'), ...(t.impact ? [plural(t.impact.events, 'event'), plural(t.impact.installs, 'install')] : [`measure ${t.measure}`])].join(', ');
  const felt = r.felt ?? lower(sentence(first.title ?? first.fingerprint));
  const lines = [`Report: ${report}`, `You feel: ${sentence(felt)}`, `Cause (${r.confidence}): ${r.cause ? sentence(r.cause) : 'no report names it'}`,
    `Fix: ${r.fix ? sentence(r.fix) : 'change the code the cause names, so this no longer happens'}`];
  const name = r.title ?? (fs.length === 1 ? first.title ?? first.fingerprint : r.cause ?? first.title ?? first.fingerprint);
  const reports = fs.map(f => [`${f.title ?? f.fingerprint}${f.seen ? ` (on ${f.seen})` : ''}: measure ${f.measure}${f.impact ? `, ${plural(f.impact.installs, 'install')}, ${plural(f.impact.events, 'event')}` : ''}. Finding: ${f.fingerprint}`, f.detail].filter(Boolean).join('\n'));
  return { name: sentence(name), lines, reports };
}

// The question for these fingerprints went to the owner.
export function askedFindings(db, outcome, fingerprints) {
  db.tx(() => { for (const fp of fingerprints) setFinding(db, outcome, fp, { state: 'asked' }); });
}

// A finding's next state: a skip keeps the measure of the moment, fixing names its fix ticket, fixed names the version or state
// that holds the fix.
// A skip may give the size it keeps (`at`: { measure, impact }, its group's at the skip); else the finding's own.
export function setFinding(db, outcome, fingerprint, { state, fix = null, fixedIn = null, at = null }) {
  if (!FINDING_STATES.includes(state)) throw new Error(`a finding's state is one of ${FINDING_STATES.slice(0, -1).join(', ')} or dropped, not ${JSON.stringify(state)}`);
  if (state === 'fixing' && !fix) throw new Error('a finding at fixing names its fix ticket');
  if (state === 'fixed' && !fixedIn) throw new Error('a finding at fixed names where its fix is (a version, a commit or a pull request)');
  db.tx(() => {
    const f = db.findings(outcome).find(x => x.fingerprint === fingerprint);
    if (!f) throw new Error(`${outcome} has no finding ${fingerprint}`);
    db.putFinding(outcome, { ...f, state, skipMeasure: state === 'skipped' ? at?.measure ?? f.measure : f.skipMeasure, skipImpact: state === 'skipped' ? (at ? at.impact : f.impact) : f.skipImpact, fix: fix ?? f.fix, fixedIn: state === 'fixed' ? fixedIn : f.fixedIn });
  });
}

// ---- Watch and file --------------------------------------------------------------------------------------------------------
// A watcher names its fix outcome (`fixOutcome` of a look; the last one named holds). Each finding due a question gets one question
// ticket (a gate, so it never runs) under the fix outcome, asking Fix it or Skip: a ticket holds one open question, and the watcher
// must keep its next look. Fix it files one fix ticket under the fix outcome, linked to the finding by its fingerprint; the watcher
// is never its parent or its blocker. The fix outcome stays open while its watcher watches; Stop watching closes the open questions.
const FIX_OF = 'fixof:', ASKED = 'findingq:';
export function nameFixOutcome(db, watcher, outcome) {
  db.addEntry({ ticket: watcher, kind: 'watchfix', key: `${FIX_OF}${outcome}:${watcher}`, body: { text: `The findings of this watch are filed under ${outcome}.`, outcome } });
}
// Every outcome some watch named as its fix outcome: one read, so the planner checks fixHold only for those.
export const fixOutcomes = db => new Set(db.keyed(FIX_OF).map(e => e.body.outcome));
export const fixOutcomeOf = (db, watcher) => db.entries(watcher, 'watchfix').filter(e => e.key.startsWith(FIX_OF)).at(-1)?.body.outcome ?? null;
const live = t => !ticketOver(t);
// A watcher watches while it is open and a line of it is at wait.
const watching = (db, id) => live(db.ticket(id)) && db.lines(id).some(l => l.state === 'wait');

// The router's hold of a fix outcome whose watcher still watches, or null (the router gives it the code fixes).
export function fixHold(db, id) {
  const by = db.keyed(`${FIX_OF}${id}:`).map(e => e.ticket).find(w => fixOutcomeOf(db, w) === id && watching(db, w));
  return by ? { text: `Stays open while ${by} watches: it files its findings here` } : null;
}

// Ask the owner about each due finding, and about each finding still new: a look that ended before it asked (withdrawn or killed in
// its apply step) left it new, and it is asked at the next look even when that look does not see it. A finding stays new, and is
// asked at a later look, while no open fix outcome is known. Each finding is set asked as soon as its question is out, so a look that
// ends part way leaves the rest new; one whose question is still open is set asked again with no second question.
// One question covers a group (its root problem): it lists its findings, the likely cause and the total installs and events. A new
// finding that joins a group whose question is open updates that question's text; one whose group has an open fix ticket joins
// that fix and asks nothing. A finding of test events only asks nothing.
// why: a Map of fingerprint to the reason it is asked again (its fix failed, or its fix was reverted), said first in the question.
export async function askFindings(db, watcher, due, adapters, rules, why = new Map()) {
  const into = fixOutcomeOf(db, watcher);
  const all = new Set([...due, ...db.findings(watcher).filter(f => f.state === 'new').map(f => f.fingerprint)]);
  if (!all.size || !live(db.ticket(into))) return [];
  const asked = [];
  const fresh = db.findings(watcher).filter(f => all.has(f.fingerprint) && (why.has(f.fingerprint) || !testOnly(f)));
  for (const [g, fs] of groupsOf(fresh)) {
    const fps = fs.map(f => f.fingerprint), again = fps.some(fp => why.has(fp));
    const fix = again ? null : db.findings(watcher).find(x => groupOf(x) === g && x.state === 'fixing' && x.fix && live(db.ticket(x.fix)))?.fix;
    if (fix) { await joinFix(db, watcher, fs, fix, adapters); asked.push(...fps); continue; }
    const open = again ? null : openGroupAsk(db, watcher, g, fps, into);
    const on = open ? askedOn(db, watcher, open) : [];
    if (open && db.openQuestion(open) && fps.every(fp => on.includes(fp))) { askedFindings(db, watcher, fps); asked.push(...fps); continue; }
    const members = [...db.findings(watcher).filter(x => on.includes(x.fingerprint) && x.state === 'asked'), ...fs.filter(f => !on.includes(f.fingerprint))];
    const one = members.length === 1 ? members[0] : null, t = totalOf(members);
    const { name, lines, reports } = questionOf(members);
    const body = [...fps.map(fp => why.get(fp)).filter(Boolean), ...lines].join('\n');
    // The question ticket holds the raw reports under the four lines; the question itself keeps them apart.
    const id = open ?? await fileChild(db, adapters, into, { title: `Fix or skip: ${name}`.slice(0, 200), body: rawBelow(body, reports), kind: 'gate', key: `finding:${watcher}:${g}:${members[0].looks}${again ? ':again' : ''}` });
    // A new report that joins an open question replaces its text: the open round closes, and the group is asked in a new one.
    const q = db.openQuestion(id);
    if (q && fps.some(fp => !on.includes(fp)) && on.length) db.addEntry({ ticket: id, kind: 'note', round: q.round, key: `settled:${id}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: more reports of the same root problem joined it.` } });
    const realNone = t.impact && t.impact.installs === 0 && t.impact.events === 0;
    const size = t.impact ? `the installs (${t.impact.installs}) or the events (${t.impact.events})` : 'the measure';
    await raise(db, id, { need: { kind: 'ticket' }, ...titleBody(`Fix "${name}", or skip it?`, 'Fix this finding of the watch, or skip it?', body), reports, quoted: true, class: 'owner', suggestion: FIX_IT,
      evidence: one ? [`${watcher} saw ${one.fingerprint} on ${one.looks} look${one.looks > 1 ? 's' : ''}, measure ${one.measure}`] : members.map(f => `${watcher} saw ${f.fingerprint} on ${f.looks} look${f.looks > 1 ? 's' : ''}, measure ${f.measure}`),
      choices: [{ label: FIX_IT, description: `One fix ticket${one ? '' : ` for all ${members.length} reports`} is filed under ${into}. ${watcher} keeps watching.` },
        { label: SKIP, description: realNone ? 'No ticket. You are asked again only when a real report comes.' : `No ticket. You are asked again only when ${size}${one ? '' : ' of the group'} ${t.impact ? 'double' : 'doubles'}.` }] }, adapters, rules);
    db.tx(() => {
      for (const f of members) db.addEntry({ ticket: watcher, kind: 'watchfix', key: `${ASKED}${watcher}:${id}:${f.fingerprint}`, body: { text: `Asked the owner about ${f.fingerprint} on ${id}.`, fingerprint: f.fingerprint, ask: id, outcome: into, group: g } });
      askedFindings(db, watcher, members.map(f => f.fingerprint));
    });
    asked.push(...fps);
  }
  return asked;
}

// The findings asked on the question ticket `ask`.
const askedOn = (db, watcher, ask) => [...new Set(db.keyed(`${ASKED}${watcher}:`).filter(e => e.body.ask === ask).map(e => e.body.fingerprint))];
// The open question ticket of a group: one asked about the group or one of these findings and not yet answered, else a ticket a
// look filed and was withdrawn before it recorded the ask (its 'made' key names the group); null when there is none.
function openGroupAsk(db, watcher, g, fps, into) {
  const done = id => !!db.entrySeq(`findingdone:${id}`);
  const hit = db.keyed(`${ASKED}${watcher}:`).filter(e => (e.body.group === g || fps.includes(e.body.fingerprint)) && !done(e.body.ask) && db.openQuestion(e.body.ask)).at(-1);
  if (hit) return hit.body.ask;
  const keys = [g, ...fps].map(k => `finding:${watcher}:${k}:`);
  return db.entries(into, 'made').filter(e => keys.some(at => e.key.startsWith(at) && /^\d+(:again)?$/.test(e.key.slice(at.length))))
    .map(e => e.body.id).find(id => live(db.ticket(id)) && !done(id)) ?? null;
}
// A finding whose group has an open fix ticket joins that fix: it is fixing with it, and the fix ticket is told.
async function joinFix(db, watcher, fs, fix, adapters) {
  for (const f of fs) {
    setFinding(db, watcher, f.fingerprint, { state: 'fixing', fix });
    const key = `joined:${watcher}:${fix}:${f.fingerprint}`, text = `${f.title ?? f.fingerprint} has the same root problem: this fix covers it too. Finding: ${f.fingerprint}`;
    if (db.addEntry({ ticket: watcher, kind: 'note', key, body: { text: `${f.fingerprint} joins the fix ${fix}.` } })) {
      try { await adapters.tracker?.comment?.(fix, text, key); } catch { /* the note on the watcher is the record */ }
    }
  }
}

// The first look after a release that changes how a finding is asked closes the finding questions still open from before, and sets
// their findings new, so the look groups them and asks again in the new words. Once per watcher and change: grouping by root problem
// (the questions asked one finding at a time), then the four-line question (owner, 2026-12-18: every open question reads the new way).
const REASKS = [
  { key: 'regrouped', closes: e => !e.body.group, why: 'the watch now asks one question per root problem' },
  { key: 'reworded', closes: () => true, why: 'the question now gives the report, what you feel, the cause and the fix' }];
export function regroupOnce(db, watcher, tracker = null) {
  let n = 0;
  for (const { key: k, closes, why } of REASKS) {
    const key = `${k}:${watcher}`;
    if (db.entrySeq(key)) continue;
    let m = 0;
    db.tx(() => {
      const open = [...new Set(db.keyed(`${ASKED}${watcher}:`).filter(closes).map(e => e.body.ask))].filter(id => !db.entrySeq(`findingdone:${id}`));
      for (const ask of open) {
        const q = db.openQuestion(ask);
        if (!q) continue;
        db.addEntry({ ticket: ask, kind: 'note', round: q.round, key: `settled:${ask}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: ${why}.` } });
        for (const fp of askedOn(db, watcher, ask)) if (db.findings(watcher).find(x => x.fingerprint === fp)?.state === 'asked') setFinding(db, watcher, fp, { state: 'new' });
        // `superseded`: the watcher's next look asks it again as a new question, which the comment names.
        db.setIntent(ask, 'cancelled', tracker, { cause: 'superseded', text: `Question ${q.round} is closed with no answer needed: ${why}. The next look of ${watcher} asks it again as a new question.` });
        db.addEntry({ ticket: watcher, kind: 'note', key: `findingdone:${ask}`, body: { text: `The question on ${ask} is closed: its findings are asked again.` } });
        db.refreshStage(ask);
        m++;
      }
      db.addEntry({ ticket: watcher, kind: 'note', key, body: { text: `Closed ${m} finding question${m === 1 ? '' : 's'}: ${why}.` } });
    });
    n += m;
  }
  return n;
}

// What a grouping look reads (the PostHog watcher's group step): the fingerprints of the new reports (seen and not known, or known
// and new; test-only ones left out), the findings still new that this look did not see (`unseen`, with their text), and the groups
// already open, each with its question or fix ticket, cause and findings.
export function groupContext(db, watcher, seen = []) {
  const known = new Map(db.findings(watcher).map(f => [f.fingerprint, f])), looked = new Set(seen.map(f => f.fingerprint));
  const unseen = [...known.values()].filter(f => f.state === 'new' && !looked.has(f.fingerprint) && !testOnly(f)).map(f => ({ fingerprint: f.fingerprint, title: f.title, detail: f.detail }));
  const fresh = seen.filter(f => { const was = known.get(f.fingerprint); return (!was || was.state === 'new') && !testOnly({ impact: impactOf(f.impact) }); }).map(f => f.fingerprint)
    .concat(unseen.map(f => f.fingerprint));
  const open = [];
  for (const [g, fs] of groupsOf([...known.values()].filter(f => ['asked', 'fixing'].includes(f.state)))) {
    const fix = fs.find(f => f.state === 'fixing')?.fix ?? null;
    const ask = fix ? null : db.keyed(`${ASKED}${watcher}:`).filter(e => fs.some(f => f.fingerprint === e.body.fingerprint)).at(-1)?.body.ask ?? null;
    open.push({ group: g, cause: fs.find(f => f.cause)?.cause ?? null, ...(fix ? { fix } : { question: ask }), findings: fs.map(f => ({ fingerprint: f.fingerprint, title: f.title })) });
  }
  return { fresh, unseen, open };
}
// The groups of a grouping look, put on the findings still new that they name (seen on this look or not): each takes that group, its
// cause and its root (the title, what the user feels, how sure the cause is, and the fix).
export function putGroups(db, outcome, groups) {
  const by = new Map();
  for (const g of Array.isArray(groups) ? groups : []) if (textOf(g?.group) && Array.isArray(g.fingerprints)) for (const fp of g.fingerprints) by.set(fp, g);
  for (const f of db.findings(outcome)) {
    const g = f.state === 'new' && by.get(f.fingerprint);
    if (!g) continue;
    const root = { title: textOf(g.title), felt: textOf(g.felt), confidence: CONFIDENCE.includes(g.confidence) ? g.confidence : null, fix: textOf(g.fix) };
    db.putFinding(outcome, { ...f, grp: textOf(g.group), cause: textOf(g.cause) ?? f.cause, root: Object.values(root).some(Boolean) ? root : f.root });
  }
}

// The fix tickets a watch filed, read on each look. A fix that is done is fixed in the state that holds its merge (as fixMerged). A fix that stopped (its run failed and the owner dropped it, or it was cancelled) sets its finding back to new: the
// Map returned holds each such fingerprint with the reason, and the look asks it again as one question that says the reason.
export async function readFixes(db, watcher, adapters) {
  const again = new Map();
  for (const f of db.findings(watcher).filter(x => x.state === 'fixing')) {
    const t = db.ticket(f.fix);
    if (t?.stage === 'done' || (t && !['stopped'].includes(t.stage) && mergedWatching(db, f.fix))) {
      // Done without the merge step marking it (fixMerged): the state that holds the merge, else its pull request.
      const n = pullOf(db, f.fix), hub = adapters.githubFor?.(t, db.runsOf(f.fix).findLast(x => db.pr(x.id))?.id) ?? adapters.github;
      let m = null;
      try { m = n ? await hub?.mergedIn?.(n) : null; } catch { m = null; }
      const fixedIn = m?.version ?? m?.commit ?? (n ? `pull request ${n}` : null);
      if (fixedIn) { setFinding(db, watcher, f.fingerprint, { state: 'fixed', fixedIn }); mergedNow(db, watcher, f.fix); continue; }
      // A fix still watched is not a failure: no change found yet is looked at again.
      if (t.stage !== 'done') continue;
      // Done with no merged change (it closed with no pull request and no release): the fault is not fixed. The finding goes back to the watcher, which asks the owner again.
      const why = `The fix ticket ${f.fix} closed with no merged change, so nothing holds the fix.`;
      db.tx(() => { db.putFinding(watcher, { ...f, state: 'new', fix: null }); db.addEntry({ ticket: watcher, kind: 'note', key: `fixstop:${watcher}:${f.fix}`, body: { text: `${why} ${f.fingerprint} can be asked again.` } }); });
      again.set(f.fingerprint, why);
    } else if (t?.stage === 'stopped') {
      const why = `The fix ticket ${f.fix} stopped: ${stopReason(db, f.fix)}.`;
      db.tx(() => { db.putFinding(watcher, { ...f, state: 'new', fix: null }); db.addEntry({ ticket: watcher, kind: 'note', key: `fixstop:${watcher}:${f.fix}`, body: { text: `${why} ${f.fingerprint} can be asked again.` } }); });
      again.set(f.fingerprint, why);
    }
  }
  return again;
}
export const pullOf = (db, id) => { const r = db.runsOf(id).findLast(x => db.pr(x.id)); return r ? db.pr(r.id) : null; };
// Why a ticket stopped: the error of its dropped run (src/runner.mjs keeps it as a finding entry), else its last failed step's.
function stopReason(db, id) {
  const dropped = db.entries(id, 'finding').findLast(e => e.body?.dropped && e.body.error)?.body.error;
  const run = db.runsOf(id).at(-1);
  const step = run && db.runSteps(run.id).findLast(s => s.state === 'failed' && s.output?.error)?.output.error;
  return String(dropped ?? step ?? (db.ticket(id)?.intent === 'cancelled' ? 'it was cancelled' : 'its run failed')).replace(/\s+/g, ' ').trim().slice(0, 300);
}

// The repository of the fix pull request a revert ticket reverts (its filing record, the 'made' entry revert:<fix> on its parent), or null.
export function revertRepo(db, t) {
  if (!t.roles?.includes(REVERT) || !t.parent) return null;
  const fix = db.entries(t.parent, 'made').find(e => e.key?.startsWith('revert:') && e.body?.id === t.id)?.key.slice('revert:'.length).replace(/:\d+$/, '');
  return (fix && db.ticket(fix)?.repo) || null;
}

// A fix after which a look still sees its finding is reverted: one revert ticket under the fix outcome, a build that reverts the fix's
// pull request. It has the revert role, so it merges without the owner's yes, and the repository of that pull
// request, its fix ticket's: never one asked of the owner. Returns { fingerprint, fix, id } for each.
export async function revertFixes(db, watcher, reverts, adapters) {
  const made = [];
  for (const { fingerprint: fp, fix, fixedIn: merged, state } of reverts) {
    const t = db.ticket(fix), n = pullOf(db, fix);
    if (!t?.parent || !n) continue;
    const body = [`Revert pull request ${n}${merged && merged !== `pull request ${n}` ? ` (merge commit ${merged})` : ''}, the fix of ${fix}: the watch of ${watcher} still sees ${fp}${state ? ` on ${state}` : ''}, a state that holds the fix.`,
      'Make the revert with git revert of that merge, and nothing else. It merges without the owner\'s yes.', `Finding: ${fp}`].join('\n');
    const id = await fileChild(db, adapters, t.parent, { title: `Revert: ${t.title ?? fix}`.slice(0, 200), body, job: adapters.tracker?.defaultJob ?? 'build', roles: [REVERT], key: `revert:${fix}:${n}`, closed: 'a revert undoes the fix where the fix sits, also once its holder closed', line: t.line ?? null, ...(t.repo ? { repo: t.repo } : {}) });
    db.addEntry({ ticket: watcher, kind: 'note', key: `reverted:${fix}`, body: { text: `${fp} is seen on a state that holds the fix ${fix}: ${id} reverts pull request ${n}, and ${fp} is asked again.` } });
    // The fix ticket keeps why it was reverted, as a held fix keeps why it holds.
    try { await adapters.tracker?.comment?.(fix, `Reverted: ${fp} is still seen${state ? ` on ${state}` : ''}, a state that holds this fix. ${id} reverts pull request ${n}.`, `reverted:${fix}`); } catch { /* the note on the watcher is the record */ }
    made.push({ fingerprint: fp, fix, id, state });
  }
  return made;
}

// A fixed finding with no cause place that a look still sees: the fix is not reverted. One note says the fault is still seen, and one ticket
// under the fix's outcome asks for the cause place, so the next report names it. Returns { fingerprint, fix, id } for each.
export async function reportStillSeen(db, watcher, items, adapters) {
  const made = [];
  for (const { fingerprint: fp, fix, state } of items) {
    const t = db.ticket(fix);
    if (!t?.parent) continue;
    const body = [`The watch of ${watcher} still sees ${fp}${state ? ` on ${state}` : ''} after the fix ${fix}. The report names no code place, and this kind of fault can come from more than one cause, so the fix is not reverted.`,
      'Find which cause this report comes from, and make the next report name its code place. Change nothing else.', `Finding: ${fp}`].join('\n');
    const id = await fileChild(db, adapters, t.parent, { title: `Name the cause still seen after: ${t.title ?? fix}`.slice(0, 200), body, job: adapters.tracker?.defaultJob ?? 'build', key: `still-seen:${fix}:${fp}`, closed: 'a cause that is named ends the watch of this finding', line: t.line ?? null, ...(t.repo ? { repo: t.repo } : {}) });
    db.addEntry({ ticket: watcher, kind: 'note', key: `still-seen:${fix}:${fp}`, body: { text: `${fp} is still seen on a state that holds the fix ${fix}. It names no cause place and its kind has more than one cause, so the fix stays and ${id} asks for the cause.` } });
    made.push({ fingerprint: fp, fix, id });
  }
  return made;
}

// The owner's answers on the finding questions, read each tick: Fix it (or his own words) files one fix ticket for the findings the
// question listed, Skip keeps each finding's skip at its group's size of that moment; either way the question ticket closes. With no
// answer to file it returns null and the tick does not wait.
export function answerFindings(db, adapters) {
  const owed = new Map();
  for (const e of db.keyed(ASKED)) {
    const { ask } = e.body;
    if (db.entrySeq(`findingdone:${ask}`)) continue;
    if (owed.has(ask)) { owed.get(ask)[0].push(e); continue; }
    const q = db.entries(ask, 'question').at(-1), r = q && ruling(db, ask, q, [FIX_IT]);
    if (r) owed.set(ask, [[e], r]);
  }
  return owed.size ? fileAnswers(db, adapters, [...owed.values()]) : null;
}

async function fileAnswers(db, adapters, owed) {
  for (const [es, r] of owed) {
    const { ask, outcome } = es[0].body, watcher = es[0].ticket, done = `findingdone:${ask}`;
    if (db.entrySeq(done)) continue;
    // The findings this question still covers: those asked on it (one that moved on, to a fix or another question, is left out).
    const fs = [...new Set(es.map(e => e.body.fingerprint))].map(fp => db.findings(watcher).find(x => x.fingerprint === fp)).filter(f => f && f.state === 'asked');
    const all = fs.length ? fs : [db.findings(watcher).find(x => x.fingerprint === es[0].body.fingerprint)].filter(Boolean);
    if (r.choice === SKIP) { const at = totalOf(all); for (const f of all) setFinding(db, watcher, f.fingerprint, { state: 'skipped', at }); }
    else if (all.length) {
      // The fix ticket carries the four lines of the question (its cause and its fix), then the raw reports, through the one fix
      // writer (src/fixes.mjs): a finding whose fix ticket is still open joins it.
      const { name, lines, reports } = questionOf(all);
      const { id: fix } = await writeFix(db, adapters, 'watcher', { watcher, outcome, ask, name, lines, reports, words: r.words, fingerprints: all.map(x => x.fingerprint) });
      for (const x of all) setFinding(db, watcher, x.fingerprint, { state: 'fixing', fix });
    }
    db.tx(() => { db.setIntent(ask, 'closed', adapters.tracker?.name); db.addEntry({ ticket: watcher, kind: 'note', key: done, body: { text: `The owner answered ${r.choice ?? 'in words'} on ${all.map(x => x.fingerprint).join(', ')}.` } }); });
  }
}

// The findings whose fix is the ticket `fix`, as [watcher, finding] (each watcher that asked about a finding has an ASKED entry).
export const fixedBy = (db, fix) => [...new Set(db.keyed(ASKED).map(e => e.ticket))].flatMap(w => db.findings(w).filter(f => f.fix === fix).map(f => [w, f]));
// Is this ticket the fix of a watch's finding?
// Every fix ticket of any watcher's findings.
export const watchFixIds = db => [...new Set([...new Set(db.keyed(ASKED).map(e => e.ticket))].flatMap(w => db.findings(w).map(f => f.fix).filter(Boolean)))];
// A fix sent back to its build starts a new round: the facts of its merge, release, hold, passes and test are the round's own.
export const roundKey = (db, fix) => { const n = db.keyed(`faultback:${fix}:`).length; return n ? `${fix}~${n}` : fix; };
const mergedWatching = (db, fix) => db.keyed(`faultmerged:${roundKey(db, fix)}`).some(e => e.key === `faultmerged:${roundKey(db, fix)}`);
// The test the build named is among the files the merge holds.
export function namedTest(db, fix) {
  const k = roundKey(db, fix), t = db.keyed(`faulttest:${k}`).find(e => e.key === `faulttest:${k}`)?.body?.read;
  const m = db.keyed(`faultmerged:${k}`).find(e => e.key === `faultmerged:${k}`)?.body?.read;
  return !!t && (m?.files ?? []).includes(t.file);
}
export const isWatchFix = (db, id) => fixedBy(db, id).length > 0;
const isVersion = s => version(s) !== null;

// The pull request of the fix ticket `fix` merged: its finding is fixed, in the state that holds the merge (the released version that
// holds it, else the merge commit). A look that sees the finding on that state or a later one asks about it again.
export async function fixMerged(db, fix, hub, pr) {
  const open = fixedBy(db, fix).filter(([, f]) => f.state === 'fixing');
  if (!open.length) return 0;
  const m = (await hub?.mergedIn?.(pr)) ?? null;
  const fixedIn = m?.version ?? m?.commit ?? `pull request ${pr}`;
  db.tx(() => { for (const [w, f] of open) { setFinding(db, w, f.fingerprint, { state: 'fixed', fixedIn }); mergedNow(db, w, fix); } });
  return open.length;
}

// Before a look's findings are kept, each merged fix is carried to a release (owner, 2026-12-12: a merged fix is in a release within
// 24 hours). A fix that merged before its release names the merge commit; once a release holds that commit, the finding names the
// version, so a look on that version or a later one finds it, and its stop window starts. A fix that no release holds yet starts one,
// once (the host's release workflow, on the base branch). One still in no release `fixRelease` after its merge comes back to the
// owner: the Map returned holds its fingerprint with what failed. A release that cannot be read changes nothing.
export async function releasedFixes(db, watcher, hubFor, policy = DEFAULT_POLICY, now = db.now()) {
  const why = new Map();
  for (const f of db.findings(watcher).filter(x => x.state === 'fixed' && x.fixedIn && x.fix)) {
    if (isVersion(f.fixedIn)) { releasedIn(db, watcher, f); continue; }
    const hub = hubFor(db.ticket(f.fix) ?? { id: f.fix });
    let v = null;
    try { v = await hub?.releaseOf?.(f.fixedIn); } catch { v = null; }
    if (v) { db.putFinding(watcher, { ...f, fixedIn: v }); releasedIn(db, watcher, { ...f, fixedIn: v }); continue; }
    if (!db.entrySeq(`${MERGED}${watcher}:${f.fix}`)) mergedNow(db, watcher, f.fix);
    const merged = db.keyed(`${MERGED}${watcher}:${f.fix}`)[0].at, started = db.keyed(`${STARTED}${watcher}:${f.fix}`)[0];
    if (now - merged >= policy.fixRelease) {
      const text = `The fix ${f.fix} merged (${f.fixedIn}), but no release holds it ${Math.round(policy.fixRelease / 3_600_000)} hours later: ${started ? `the release started at ${new Date(started.at).toISOString()} did not finish` : 'no release could be started'}.`;
      db.tx(() => { db.putFinding(watcher, { ...f, state: 'new', fix: null }); db.addEntry({ ticket: watcher, kind: 'note', key: `fixunreleased:${watcher}:${f.fix}`, body: { text } }); });
      why.set(f.fingerprint, text);
    } else if (!started && typeof hub?.startRelease === 'function') {
      try { await hub.startRelease(); } catch { continue; } // not started: the next look tries again, and the 24 hours still count
      db.addEntry({ ticket: watcher, kind: 'note', key: `${STARTED}${watcher}:${f.fix}`, body: { text: `The fix ${f.fix} merged and no release holds it: a release is started.` } });
    }
  }
  return why;
}
const MERGED = 'fixmerged:', STARTED = 'fixrelstart:', RELEASED = 'fixrel:', HELD = 'fixheld:', RAN = 'fixran:';
const mergedNow = (db, watcher, fix) => db.addEntry({ ticket: watcher, kind: 'note', key: `${MERGED}${watcher}:${fix}`, body: { text: `The fix ${fix} merged.` } });
// The first look that knows the version of a fix starts its stop window.
const releasedIn = (db, watcher, f) => db.addEntry({ ticket: watcher, kind: 'note', key: `${RELEASED}${watcher}:${f.fingerprint}:${f.fixedIn}`, body: { text: `The fix ${f.fix} of ${f.fingerprint} is in ${f.fixedIn}.` } });

// After a look's findings are kept: a fix whose finding no look saw on its version or a later one for the stop window since that
// version came is confirmed, once, on the watcher and on the fix ticket. A finding seen there is no longer fixed (recordFindings).
export async function heldFixes(db, watcher, adapters = {}, policy = DEFAULT_POLICY, now = db.now()) {
  const held = [];
  for (const f of db.findings(watcher).filter(x => x.state === 'fixed' && x.fix && isVersion(x.fixedIn))) {
    // The window starts at the first install that ran a version holding the fix, never at the release; it also needs the named test.
    const since = db.keyed(`${RAN}${watcher}:${f.fingerprint}:${f.fixedIn}`)[0]?.body?.read?.at;
    const key = `${HELD}${watcher}:${f.fingerprint}:${f.fixedIn}`;
    if (since == null || now - since < policy.fixStop || db.entrySeq(key) || !namedTest(db, f.fix)) continue;
    const text = `${f.title ?? f.fingerprint} has not shown on ${f.fixedIn} or later for ${Math.round(policy.fixStop / 3_600_000)} hours since an install ran it: the fix ${f.fix} holds.`;
    db.addEntry({ ticket: watcher, kind: 'note', key, body: { text } });
    try { await adapters.tracker?.comment?.(f.fix, text, key); } catch { /* the note on the watcher is the record */ }
    held.push(f.fingerprint);
  }
  return held;
}
// The step ran: a non-test install of a version that holds the fix opened the app (an app finding) or started the engine (an engine one).
// `ran` is the look's list of { event, version, at }. Written once for each finding and fixed version.
export function noteRan(db, watcher, ran = []) {
  let n = 0;
  for (const f of db.findings(watcher).filter(x => x.state === 'fixed' && x.fix && isVersion(x.fixedIn))) {
    const ev = String(f.fingerprint).startsWith('engine_fault') ? ['engine_started'] : String(f.fingerprint).startsWith('app_fault') ? ['app_opened'] : ['engine_started', 'app_opened'];
    const first = ran.filter(r => ev.includes(r.event) && r.version && containsFix(r.version, f.fixedIn)).map(r => r.at).sort((a, b) => a - b)[0];
    const key = `${RAN}${watcher}:${f.fingerprint}:${f.fixedIn}`;
    if (first != null && !db.entrySeq(key)) { db.addEntry({ ticket: watcher, kind: 'note', key, body: { text: `An install ran ${f.fixedIn} or later: the fix ${f.fix} is in use.`, read: { at: first } } }); n++; }
  }
  return n;
}

// Stop watching: every finding question still open closes with no answer needed, and its finding is dropped. Fix tickets go on.
function closeFindingQuestions(db, watcher, tracker) {
  for (const ask of [...new Set(db.keyed(`${ASKED}${watcher}:`).map(e => e.body.ask))]) {
    const done = `findingdone:${ask}`;
    if (db.entrySeq(done)) continue;
    const q = db.openQuestion(ask);
    if (q) db.addEntry({ ticket: ask, kind: 'note', round: q.round, key: `settled:${ask}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: the owner stopped watching ${watcher}.` } });
    const fps = askedOn(db, watcher, ask);
    for (const fp of fps) if (db.findings(watcher).find(x => x.fingerprint === fp)?.state === 'asked') setFinding(db, watcher, fp, { state: 'dropped' });
    db.setIntent(ask, 'cancelled', tracker, { cause: 'nothing left', text: `This question needs no answer: the owner stopped watching ${watcher}, so nothing is left to decide.` });
    db.addEntry({ ticket: watcher, kind: 'note', key: done, body: { text: `Stopped watching: the question on ${fps.join(', ')} is closed.` } });
    db.refreshStage(ask);
  }
}

// The rows judgeLines writes. A wait's next look is clamped to the floor and the ceiling and never set past the line's date; a line
// with no date (the owner stopped watching it) cannot wait: it is not met.
// A line with a proof is never judged by a review: the proof check reads it (src/proof-read.mjs), and its row is
// the engine's. `states` holds each proof line's state (src/proof-watch.mjs lineStates): met is met, anything else waits, with no next
// look and no wake (a proof wakes its proof check, never the review). A line no longer watched keeps its stored state (an open one
// waits). The review's result, value and method for it are dropped.
// A wait's next look counts from `from`, when the look started, so the slot stays fixed whatever the look's run time; a slot
// already past is due at once.
// A proof line's look clock (live, 2026-12-22: a series whose review files its next round once a week took a proof on its line; the
// line then set no look, no review ran and the round that came due was never filed). The proof check reads the number; the review
// still has standing work on the outcome's own clock. Its entry for the line may give `look`, the minutes to its next look: kept
// between the floor and the ceiling like a wait's. A line that has a clock keeps it at the ceiling when a look gives none, so a
// look that forgets it never ends the looks; `look: 0` ends it. A line with no clock and no `look` sets none, as before.
export function lookClock(look, had, policy = DEFAULT_POLICY) {
  if (look === 0) return null;
  if (typeof look === 'number' && look > 0) return Math.min(Math.max(look * 60_000, policy.watchFloor), policy.watchCeiling);
  return had != null ? policy.watchCeiling : null;
}
export function judgedRows(r, lines, now, policy = DEFAULT_POLICY, states = new Map(), from = now) {
  return r.lines.map(l => {
    const stored = lines.find(x => x.line === l.line);
    if (stored?.proof) {
      const state = states.get(l.line)?.state === 'met' ? 'met' : stored.due == null ? (stored.state === 'open' ? 'wait' : stored.state) : 'wait';
      // Its look clock (lookClock): the review's own next look, kept beside the proof check and never in place of it.
      const minutes = state === 'wait' && stored.due != null ? lookClock(l.look, stored.next, policy) : null;
      return { line: l.line, state, value: stored.value ?? null, evidence: stored.evidence ?? null, method: stored.method ?? null, waits: stored.waits ?? null, at: stored.at ?? null, next: minutes == null ? null : Math.min(from + minutes, stored.due), wake: null };
    }
    if (SETTLED.includes(l.result)) {
      const { ticket, round } = l.answer;
      return { line: l.line, state: 'met', value: l.result, evidence: `${l.result === 'waived' ? 'Waived' : 'Dropped'} by the owner's answer on ${ticket}, round ${round}${l.evidence ? `: ${l.evidence}` : ''}`, method: null, waits: null, settled: { kind: l.result, ticket, round } };
    }
    // A line that runs until a date is never met before it: a met answer is a wait.
    const held = l.result === 'met' && stored && heldUntil(stored.text, now) !== null;
    const state = held ? 'wait' : l.result;
    const row = { line: l.line, state, value: l.value, evidence: l.evidence, method: typeof l.method === 'string' ? l.method : null, waits: l.waits ?? null };
    if (state !== 'wait') return row;
    if (stored?.due == null) return { ...row, state: 'not met' };
    if (held) return { ...row, next: Math.min(from + policy.watchCeiling, stored.due), wake: null };
    const minutes = Math.min(Math.max(l.next * 60_000, policy.watchFloor), policy.watchCeiling);
    return { ...row, next: Math.min(from + minutes, stored.due), wake: l.wakeOn ? JSON.stringify(l.wakeOn) : null };
  });
}

// Once for a database: a proof line a review watched on a clock before it took its proof (it still holds the review's method, and
// its outcome has look notes) lost that clock when the proof was written, and nothing starts its review again. Each gets one look
// now; that look keeps the clock (`look`) or ends it (`look: 0`). Returns the lines it set, [{ outcome, line }].
const CLOCKS_BACK = 'watch:proof-look-clocks';
export function restoreLookClocks(db, now = db.now()) {
  if (db.kv(CLOCKS_BACK) !== null) return [];
  const set = [];
  db.tx(() => {
    for (const [id, lines] of db.watched()) {
      if (db.ticket(id)?.intent !== 'open' || !db.keyed(lookKey(id)).length) continue;
      for (const l of lines) if (l.proof && l.state === 'wait' && l.next == null && l.method != null && l.due != null) { db.lookAt(id, l.line, now); set.push({ outcome: id, line: l.line }); }
    }
    db.kv(CLOCKS_BACK, String(now));
  });
  return set;
}

// A line at wait whose proof the owner removed: no proof check reads it and no look is set, so only a review can judge it, and it is due
// now (live, 2026-12-27: such lines sat until the default date, 30 days out, and held every ticket behind their outcome).
const unread = l => !!l.removed && !l.proof && !l.wake;

// A watched outcome's looks: its last good look, its next look and the gate (the floor since the last look and the day's cap).
function looksOf(db, id, wait, now, policy) {
  const looks = db.keyed(lookKey(id)).map(e => e.at);
  const last = Math.max(0, ...looks, ...wait.map(l => l.at ?? 0));
  const today = looks.filter(at => at > now - DAY);
  const gate = Math.max(last + policy.watchFloor, today.length >= policy.watchLooks ? today[today.length - policy.watchLooks] + DAY : 0);
  return { last, gate, next: Math.min(...wait.map(l => l.next ?? (unread(l) ? now : Infinity))) };
}

// Why an outcome's next review waits, as { text, until } (the router's hold `watch`), or null when it is due. It waits while no line is open
// or not met, a line is at wait and no date has come, until the earliest next look or a wake event; both also need the floor since
// the last look and a free look under the day's cap. The look at the date needs neither. A line with a proof sets no look: its proof
// check reads it (src/proof-read.mjs), and the review runs once the check met it. A look may start `watchEarly` before its next look, and the
// next counts from its start: each gap is at most the interval while a start is less late than that (live, 2026-12-18: 0 to 17 s).
export function watchHold(db, id, lines, now = null, policy = DEFAULT_POLICY) {
  const wait = lines.filter(l => l.state === 'wait');
  if (!wait.length || lines.some(l => l.state === 'open' || l.state === 'not met')) return null;
  now ??= db.now();
  const date = Math.min(...wait.map(l => l.due ?? Infinity));
  if (now >= date) return null;
  const { last, gate, next } = looksOf(db, id, wait, now, policy);
  const seen = l => { const w = l.wake ? JSON.parse(l.wake) : null; return !!w && [id, w.ticket].filter(Boolean).some(t => db.eventSeen(t, last + 1, w.events)); };
  const woke = wait.some(seen), early = next - policy.watchEarly;
  if (now >= gate && (now >= early || woke)) return null;
  const until = Math.min(date, woke ? gate : Math.max(gate, early));
  return { text: Number.isFinite(until) ? `Watching until ${new Date(until).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'Watching its proofs', until };
}

// The earliest time a held watch falls due, for the controller's timer; null when nothing is watched.
export function watchDue(db, now = db.now()) {
  const at = [];
  for (const [id, lines] of db.watched()) {
    if (!['new', 'ready'].includes(db.ticket(id)?.stage)) continue;
    const h = watchHold(db, id, lines, now);
    if (h && Number.isFinite(h.until)) at.push(h.until);
  }
  return at.length ? Math.min(...at) : null;
}

// The owner's answer to the last-look question, written once, before the next review reads the lines: "Watch 30 more days" moves
// the date of the lines it named; "Stop watching" sets them not met, with no date, so they cannot wait again.
export function applyWatchAnswer(db, id, policy = DEFAULT_POLICY, tracker = null) {
  const q = db.entries(id, 'question').filter(e => e.body?.watch).at(-1);
  const key = q && `watched:${id}:${q.round}`;
  const r = q && ruling(db, id, q, [WATCH_MORE]);
  if (!r || db.entrySeq(key)) return null;
  const lines = q.body.watch;
  db.tx(() => {
    if (r.go) db.watchLines(id, lines, { due: db.now() + policy.watchDays * DAY });
    else if (r.choice === WATCH_STOP) { db.watchLines(id, lines, { stop: true }); closeFindingQuestions(db, id, tracker); }
    db.addEntry({ ticket: id, kind: 'note', key, body: { text: `The owner answered ${r.choice ?? 'in words'} for line${lines.length > 1 ? 's' : ''} ${lines.join(', ')}.` } });
  });
  return r.choice;
}

// ---- The missed-look alarm (owner, 2026-12-11: part of the watch itself, not of one watcher; on the timer, never on an event) ----
// A look is late when no good look came one look interval after it fell due: no look started (the engine was down, or nothing
// started it), or its looks keep failing. The interval is the time from the last good look to the next look it set. The alarm is
// one question on the watcher, once per gap (keyed by the last good look), that never holds its looks, and the next good look closes it.
// An open question that holds its ticket's work: any but a missed-look alarm.
export const holdsWork = (db, id) => { const q = db.openQuestion(id); return !!q && !holdsNoWork(q.body); };
const missedKey = (id, last) => `missed:${id}:${last}`;
const at = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

// A watcher's work stream, as missedLooks last read it: 'off' while the stream is off or has 0 slots, or while the engine holds the
// outcome back itself (an open child ticket, an open blocker, a hold), then the time it came back on.
const streamKey = id => `lookStream:${id}`;

// When the look of a watched outcome counts as missed, as { last, next, late } (ms); null when it is not watched, its date has come
// (the look at the date asks its own question), or its work stream is off (nothing there can look). A pause counts nothing late: a look
// that fell due before the engine resumed (at `resumed`) or its stream came back on falls due then, and catches up from the dated readings.
export function lookLate(db, id, lines, now = db.now(), policy = DEFAULT_POLICY, resumed = 0) {
  const stream = db.kv(streamKey(id));
  if (stream === 'off') return null;
  resumed = Math.max(resumed, Number(stream) || 0);
  const wait = lines.filter(l => l.state === 'wait');
  if (!wait.length || lines.some(l => l.state === 'open' || l.state === 'not met')) return null;
  if (now >= Math.min(...wait.map(l => l.due ?? Infinity))) return null;
  const { last, gate, next } = looksOf(db, id, wait, now, policy);
  if (!last || !Number.isFinite(next)) return null;
  return { last, next, late: Math.max(next, gate, last < resumed ? resumed : 0) + Math.max(next - last, policy.watchFloor) };
}

// Run on each tick of the engine, the first one at its start: note which watchers' work streams are off (`paused`, the controller's
// pausedLanes: off or 0 slots, owner 2026-12-20), close each alarm whose gap a good look ended or whose stream went off, then raise one
// for each watcher whose look is late and has no alarm yet for this gap. A watcher with another question open is asked nothing more.
// `held(ticket)` says the engine holds the ticket back itself (the controller's heldBack): its look cannot start, so it is not late;
// when the hold ends, the look falls due then, as after a pause.
export async function missedLooks(db, adapters = {}, rules = {}, policy = DEFAULT_POLICY, resumed = 0, paused = () => false, held = () => false) {
  const now = db.now(), watched = db.watched();
  for (const [id] of watched) {
    const off = paused(db.ticket(id) ?? { id }) || held(db.ticket(id) ?? { id }), was = db.kv(streamKey(id));
    if (off && was !== 'off') db.kv(streamKey(id), 'off');
    else if (!off && was === 'off') db.kv(streamKey(id), now);
  }
  for (const k of db.kvKeys(streamKey(''))) if (!watched.has(k.slice(streamKey('').length))) db.kvDelete(k);
  for (const e of db.keyed('missed:')) {
    const q = db.openQuestion(e.ticket);
    if (!q?.body?.missed || q.round !== e.round) continue;
    if (lookLate(db, e.ticket, db.lines(e.ticket), now, policy, resumed)?.last === q.body.missed) continue;
    const why = db.kv(streamKey(e.ticket)) === 'off' ? (held(db.ticket(e.ticket) ?? { id: e.ticket }) && !paused(db.ticket(e.ticket) ?? { id: e.ticket }) ? 'the engine holds its look back (an open child ticket, an open blocker or a hold), so a missed look is not late' : 'its work stream is off, so a missed look is not late') : 'the watcher looked again';
    db.tx(() => {
      db.addEntry({ ticket: e.ticket, kind: 'note', round: q.round, key: `settled:${e.ticket}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: ${why}.` } });
      db.refreshStage(e.ticket);
    });
  }
  let raised = 0;
  for (const [id, lines] of watched) {
    const t = db.ticket(id), d = t?.intent === 'open' && lookLate(db, id, lines, now, policy, resumed);
    if (!d || now <= d.late || db.entrySeq(missedKey(id, d.last)) || db.openQuestion(id)) continue;
    const failing = db.runsOf(id).some(r => r.started >= d.next);
    const waiting = lines.filter(l => l.state === 'wait').map(l => l.line);
    const round = await raise(db, id, { need: { kind: 'ticket' }, ...titleBody(`Watcher ${id} has had no good look since ${at(d.last)}. Keep watching, or stop watching?`, 'A watcher has had no good look for more than one look interval. Keep watching, or stop watching?',
      `Watcher ${id} ("${t.title ?? id}") last looked at ${at(d.last)}. Its next look was due at ${at(d.next)}, and ${failing ? 'its looks since then have failed' : 'no look has started since then'}. This question closes by itself at the next good look.`),
      choices: [{ label: WATCH_KEEP, description: 'The engine keeps looking on its timer. Nothing changes.' },
        { label: WATCH_STOP, description: `Line${waiting.length > 1 ? 's' : ''} ${waiting.join(', ')} read not met. The next review files work, or asks you.` }],
      suggestion: WATCH_KEEP, evidence: [`last good look: ${at(d.last)}`, `next look due: ${at(d.next)}`, failing ? 'looks started since then and failed' : 'no look started since then'],
      watch: waiting, missed: d.last, quoted: true, class: 'owner' }, adapters, rules);
    db.addEntry({ ticket: id, kind: 'note', round, key: missedKey(id, d.last), body: { text: `Watcher ${id} missed its look: no good look since ${at(d.last)}.` } });
    raised++;
  }
  return raised;
}

// The tracker's own deadline on each watched outcome (Linear: the ticket's SLA, which Linear marks breached on the board by itself), set
// after each look to the time the next look counts as missed: a missed look shows on the board in time also while the engine is down or
// its Mac sleeps (live, 2026-12-15: the engine's Mac slept 13 hours, and the engine's alarm came 10.7 hours late).
// The end of the watch clears it. A ticket of another source, or a tracker with no `deadline`, is left out.
const deadlineKey = id => `lookDeadline:${id}`;
export async function sendDeadlines(db, tracker, policy = DEFAULT_POLICY) {
  if (!tracker?.deadline) return 0;
  const want = new Map(), now = db.now();
  for (const [id, lines] of db.watched()) {
    const t = db.ticket(id), d = t?.intent === 'open' && t.source === tracker.name && lookLate(db, id, lines, now, policy);
    if (d) want.set(id, d.late);
  }
  for (const k of db.kvKeys(deadlineKey(''))) if (!want.has(k.slice(deadlineKey('').length))) want.set(k.slice(deadlineKey('').length), null);
  let sent = 0;
  for (const [id, late] of want) {
    if (db.kv(deadlineKey(id)) === (late === null ? null : String(late))) continue;
    await tracker.deadline(id, late);
    if (late === null) db.kvDelete(deadlineKey(id)); else db.kv(deadlineKey(id), late);
    sent++;
  }
  return sent;
}

// The earliest time a watcher's look counts as missed, for the controller's timer; null when none is pending.
export function missedDue(db, now = db.now(), policy = DEFAULT_POLICY, resumed = 0) {
  const due = [];
  for (const [id, lines] of db.watched()) {
    const d = db.ticket(id)?.intent === 'open' && lookLate(db, id, lines, now, policy, resumed);
    if (d && !db.entrySeq(missedKey(id, d.last)) && !db.openQuestion(id)) due.push(d.late + 1);
  }
  return due.length ? Math.min(...due) : null;
}

// The owner's answers on an outcome and on every ticket under it, each { ticket, round, asked, said }, oldest ticket first. An answer
// the engine decided for him (src/questions.mjs decide, which writes a decision entry) is no answer of his and is left out.
export function ownerAnswers(db, outcome) {
  const tree = [outcome];
  for (let i = 0; i < tree.length; i++) tree.push(...db.children(tree[i]).map(c => c.id).filter(c => !tree.includes(c)));
  return tree.flatMap(id => {
    const decided = new Set(db.entries(id, 'decision').map(d => d.round)), questions = db.entries(id, 'question');
    return db.entries(id, 'answer').filter(a => !decided.has(a.round)).map(a => ({ ticket: id, round: a.round,
      asked: String(questions.findLast(q => q.round === a.round)?.body?.text ?? '').slice(0, 300), said: [a.body?.choice, a.body?.text].filter(Boolean).join(': ').slice(0, 600) }));
  });
}

// The faults of a review's waived and dropped lines, one plain sentence each: each names an answer, { ticket, round }, of the owner
// on this outcome or on a ticket under it (ownerAnswers). An answer that does not exist, or that the engine gave, is refused.
export function ownerAnswerFaults(db, outcome, lines = []) {
  const settled = lines.filter(l => SETTLED.includes(l?.result));
  const his = settled.length ? ownerAnswers(db, outcome) : [];
  return settled.filter(l => !his.some(a => a.ticket === l.answer.ticket && a.round === l.answer.round))
    .map(l => `line ${l.line} is ${l.result} on an answer on ${l.answer.ticket}, round ${l.answer.round}, that is no answer of the owner on this outcome or a ticket under it`);
}
