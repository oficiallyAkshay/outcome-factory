// A fault fix stays open after its merge and watches (the `made` entries keyed `diagnose:`; src/diagnose.mjs files them). No agent runs
// and it holds no slot: the wait is a time wait at the end of the build run (src/runner.mjs), after the deploy wait, with no edit of any
// runbook file.
//  - The version that holds the fix: a fix in the engine's repository is held by the running engine when it is the release that holds
//    the merge commit or a later one (`containsFix`), or when the checkout holds the commit (git says so). A fix in another repository
//    is held once it is merged and deployed. A merge no release holds yet starts one (as `releasedFixes` does); one alarm after
//    `fixReleaseHours`.
//  - The broken ticket stops waiting once the running engine holds the fix: its link to the fix is taken off (`freeBroken`), so the
//    planner, the router and the card read one state.
//  - A pass: the broken step completed on a version that holds the fix (`passOn`, run after every step that ends done).
//  - Confirmed, by one function from typed fields (`confirmed`), never from a stored yes: a pass on a holding version, `faultQuietHours`
//    after that pass, no record of the same fault on a holding version since the merge, and the named test (`faultTest`) among the
//    merged files. Then one comment closes it: version, hours, count of passes.
//  - No pass within `faultUnconfirmedDays` of the merge: the fix ends unconfirmed (intent cancelled, never done).
//  - Any fault fix that ends without confirmation has a typed reason: reverted, duplicate, cancelled-by-owner or unconfirmed.
//  - `closedEarly` is the number `outcome-factory faults --closed-early` prints.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { containsFix } from './watch.mjs';
import { sameFault, commitOf } from './fault-record.mjs';
import { fixEnded, engineRepo } from './fixes.mjs';
import { ended } from './board-facts.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { ROOT } from './code-place.mjs';
import { VERSION } from './update.mjs';
import { time } from './until.mjs';
import { stepDone } from './step-hooks.mjs';
import { needsTest } from './fault-fix.mjs';
export { needsTest };

export const WATCHING = 'Watching that the fault stays gone';
export const UNCONFIRMED = 'Unconfirmed: the broken step did not run';
export const REASONS = ['reverted', 'duplicate', 'cancelled-by-owner', 'unconfirmed'];
const HOUR = 3_600_000, DAY = 24 * HOUR;
const kind = 'faultwatch';
const K = (fix, part) => `faultwatch:${fix}:${part}`;

export const isFaultFix = (db, id) => db.keyed('diagnose:').some(e => e.kind === 'made' && e.body?.id === id);
// The first record that names this fix: the fault it was filed for.
export const originOf = (db, fix) => db.keyed('fault:').find(e => e.kind === 'fault' && e.body?.fix === fix) ?? null;
const one = (db, fix, part) => db.keyed(K(fix, part))[0] ?? null;
const passesOf = (db, fix) => db.keyed(K(fix, 'pass:')).filter(e => e.kind === kind);
export const mergeOf = (db, fix) => one(db, fix, 'merged');
export const endOf = (db, fix) => { const e = one(db, fix, 'end'); return e && !e.body.reopened ? e : null; };
const confirmedAt = (db, fix) => one(db, fix, 'confirmed');
const faultFixes = db => [...new Set(db.keyed('diagnose:').filter(e => e.kind === 'made' && e.body?.id).map(e => e.body.id))];

// The state of the engine that is running now.
export const running = () => ({ version: VERSION, commit: commitOf() });
// Whether the checkout holds a commit: true or false from git, null when there is no checkout or git cannot say.
export function inCheckout(commit, head = 'HEAD') {
  if (!commit || !head || !existsSync(join(ROOT, '.git'))) return null;
  try { execFileSync('git', ['merge-base', '--is-ancestor', commit, head], { cwd: ROOT, stdio: 'ignore', timeout: 3000 }); return true; } catch (e) { return e?.status === 1 ? false : null; }
}
// Whether a state ({ version, commit }) holds the fix of a merge record. A fix in another repository holds once it is merged and deployed.
export function holds(m, state = running(), ancestor = inCheckout) {
  if (!m) return false;
  if (!m.engine) return true;
  if (m.version && state?.version && containsFix(state.version, m.version)) return true;
  return !!(m.commit && state?.commit && ancestor(m.commit, state.commit) === true);
}

// The merge of a fix: once, with the merge commit, its release version (when one holds it), the files it changed and its named test.
export async function noteMerge(db, { fix, pr, hub, engine, faultTest }) {
  const had = mergeOf(db, fix);
  if (had) return had;
  const m = (await hub?.mergedIn?.(pr).catch(() => null)) ?? null;
  if (engine && !m?.commit) return null; // no merge commit yet: the next look asks again
  const files = await Promise.resolve(hub?.mergedFiles?.(pr)).catch(() => null);
  db.addEntry({ ticket: fix, kind, key: K(fix, 'merged'), body: { pr, commit: m?.commit ?? null, version: m?.version ?? null, engine: !!engine, files: Array.isArray(files) ? files : null, faultTest: faultTest ?? null } });
  return mergeOf(db, fix);
}

// A merge no release holds: read the release again, start one once, and raise one alarm after fixReleaseHours.
async function carry(db, { fix, hub, merge, state, policy, now }) {
  const m = merge.body;
  if (!m.engine || m.version || holds(m, state)) return;
  let v = null;
  try { v = await hub?.releaseOf?.(m.commit); } catch { v = null; }
  if (v) { db.patchEntry(merge.key, { version: v }); return; }
  const started = one(db, fix, 'release-started');
  if (!started && typeof hub?.startRelease === 'function') {
    try { await hub.startRelease(); db.addEntry({ ticket: fix, kind, key: K(fix, 'release-started'), body: { text: `The fix ${fix} merged and no release holds it: a release is started.` } }); } catch { /* the next look tries again */ }
  }
  if (now - merge.at >= policy.fixRelease) db.alarm({ key: `fixrelease:${fix}`, ticket: fix, text: `The fix ${fix} merged, but no release holds it ${Math.round(policy.fixRelease / HOUR)} hours later${started ? ': the release did not finish' : ': no release could be started'}.` });
}

// The broken step completed on a version that holds a fix: one pass entry with the fix, the step and the version.
export function passOn(db, run, id) {
  const r = db.run(run);
  if (!r) return 0;
  let n = 0;
  for (const e of db.keyed('fault:')) {
    const b = e.body;
    if (e.kind !== 'fault' || !b?.fix || b.ticket !== r.ticket || b.step !== id || b.fix === r.ticket) continue;
    const merge = mergeOf(db, b.fix);
    if (!merge || endOf(db, b.fix) || !holds(merge.body, running())) continue;
    const s = running();
    if (db.addEntry({ ticket: b.fix, kind, key: K(b.fix, `pass:${run}:${id}`), body: { fix: b.fix, step: id, version: s.version, commit: s.commit } })) n++;
  }
  return n;
}
stepDone.push(passOn);

// Confirmed, from typed fields alone. `upto` reads the state as it was then (a close that is judged again later).
export function confirmed(db, fix, { now = db.now(), policy = DEFAULT_POLICY, upto = Infinity } = {}) {
  const merge = mergeOf(db, fix), why = [];
  if (!merge) return { ok: false, why: ['not merged'], passes: 0 };
  const mb = merge.body, origin = originOf(db, fix);
  const held = (version, commit) => holds(mb, { version, commit });
  const passes = passesOf(db, fix).filter(p => p.at <= upto && held(p.body.version, p.body.commit));
  const first = passes[0];
  if (!first) why.push('no pass on a version that holds the fix');
  else if (now - first.at < policy.faultQuiet) why.push('the quiet time is not over');
  const again = origin ? db.keyed('fault:').filter(e => e.kind === 'fault' && e.at > merge.at && e.at <= upto && e.key !== origin.key && sameFault(origin.body, e.body) && held(e.body.version, e.body.commit)) : [];
  if (again.length) why.push('the same fault came again on a version that holds the fix');
  if (needsTest(db, fix) && !(mb.faultTest?.file && Array.isArray(mb.files) && mb.files.includes(mb.faultTest.file))) why.push('the named test is not among the merged files');
  return { ok: !why.length, why, passes: passes.length, version: first?.body.version ?? null, hours: first ? Math.floor((now - first.at) / HOUR) : 0 };
}

// The broken ticket stops waiting for the fix: the link comes off.
export async function freeBroken(db, adapters, fix) {
  const broken = originOf(db, fix)?.body.ticket, cur = broken && db.ticket(broken);
  if (!cur || !(cur.blockers ?? []).includes(fix)) return false;
  try { if (cur.source !== 'local') await adapters?.tracker?.unblock?.(fix, broken); } catch { return false; }
  db.upsertTicket({ id: cur.id, source: cur.source, blockers: cur.blockers.filter(y => y !== fix) }, { by: 'engine' });
  db.addEntry({ ticket: broken, kind: 'note', key: `fault-held:${broken}:${fix}`, body: { text: `The running engine holds the fix ${fix}, so ${broken} no longer waits for it.` } });
  return true;
}

// A fix that ends without confirmation: its reason, the intent cancelled, the broken ticket free, one comment.
export async function endFix(db, adapters, fix, reason, text) {
  if (!REASONS.includes(reason)) throw new Error(`no close reason ${reason}`);
  if (endOf(db, fix)) return false;
  db.addEntry({ ticket: fix, kind, key: K(fix, 'end'), body: { reason, text } });
  db.setIntent(fix, 'cancelled', adapters?.tracker?.name ?? null, { cause: reason, text });
  try { await adapters?.tracker?.comment?.(fix, text, K(fix, 'comment')); } catch { /* the record stands */ }
  await freeBroken(db, adapters, fix);
  return true;
}

// The ticket a no-change result names that holds the change: a fault fix that is itself watched.
const holder = (db, fix, outputs) => {
  const text = Object.values(outputs ?? {}).map(v => (typeof v === 'string' ? v : [v?.result, v?.note].filter(x => typeof x === 'string').join(' '))).join(' ');
  return (text.match(/\b[A-Z][A-Z0-9]*(?:-\d+)+\b/g) ?? []).find(id => id !== fix && isFaultFix(db, id) && endOf(db, id)?.body.reason !== 'unconfirmed') ?? null;
};

// The end of a build run of a fault fix: null when the ticket may be done (not a fault fix, confirmed, or ended), else the wait.
export async function watchFix(db, { run, runbook, ticket, outputs = {}, adapters = {}, rules = {}, policy = DEFAULT_POLICY, state = running() }) {
  const fix = ticket.id;
  if (!isFaultFix(db, fix) || endOf(db, fix) || confirmedAt(db, fix)) return null;
  const pr = db.pr(run);
  if (!pr) {
    const dup = holder(db, fix, outputs);
    await endFix(db, adapters, fix, dup ? 'duplicate' : 'unconfirmed', dup ? `Closed as a duplicate: ${dup} holds the change, and it is watched.` : `${UNCONFIRMED}. This fix made no pull request.`);
    return null;
  }
  const now = db.now(), hub = adapters.githubFor?.(ticket, run) ?? adapters.github;
  const engine = (ticket.repo ?? null) === (engineRepo(adapters, rules.filing?.alarms) ?? null);
  const faultTest = Object.values(outputs).findLast(v => v?.faultTest)?.faultTest ?? null;
  const merge = await noteMerge(db, { fix, pr, hub, engine, faultTest });
  const sid = `${runbook.id}/watch`;
  const wait = () => {
    db.addEntry({ ticket: fix, kind: 'note', key: K(fix, 'watching'), body: { text: WATCHING } });
    db.setStep(run, sid, 'waiting', { watching: WATCHING, until: time(db.now() + Math.max(60_000, policy.recheck ?? 600_000)) });
    return { state: 'waiting', step: sid };
  };
  if (!merge) return wait();
  await carry(db, { fix, hub, merge, state, policy, now });
  if (holds(mergeOf(db, fix).body, state)) await freeBroken(db, adapters, fix); // a release found just now counts
  const c = confirmed(db, fix, { now, policy });
  if (c.ok) {
    db.addEntry({ ticket: fix, kind, key: K(fix, 'confirmed'), body: { version: c.version, hours: c.hours, passes: c.passes } });
    try { await adapters.tracker?.comment?.(fix, `Confirmed: the fault has not come back on ${c.version} or a later version for ${c.hours} hours since the broken step passed. Passes of the broken step: ${c.passes}.`, K(fix, 'comment')); } catch { /* the entry stands */ }
    return null;
  }
  if (!passesOf(db, fix).length && now - merge.at >= (policy.faultUnconfirmedDays ?? 7) * DAY) {
    await endFix(db, adapters, fix, 'unconfirmed', `${UNCONFIRMED}. It did not run on a version that holds the fix for ${policy.faultUnconfirmedDays ?? 7} days.`);
    return null;
  }
  return wait();
}

// A later same fault on a version that holds a fix opens it again: the owner's cancel or close ends a watch and reopens nothing.
// (A ticket that ended with no reason entry and a cancelled intent was cancelled by a person: every engine end writes its reason first.)
export function reasonOf(db, fix) {
  const e = endOf(db, fix)?.body.reason;
  if (e) return e;
  return db.ticket(fix)?.intent === 'cancelled' ? 'cancelled-by-owner' : null;
}

// The number of `faults --closed-early`.
export function closedEarly(db, { now = db.now(), policy = DEFAULT_POLICY, state = running() } = {}) {
  const fixes = faultFixes(db);
  const sure = fixes.filter(f => confirmedAt(db, f));
  const first = Math.min(...sure.map(f => confirmedAt(db, f).at));
  let n = 0;
  // 1. Done since the first confirmed one, that the function does not confirm and that have no excusing reason.
  for (const f of fixes) {
    const t = db.ticket(f);
    if (!sure.length || !t || t.stage !== 'done' || (db.runsOf(f).at(-1)?.ended ?? 0) < first) continue;
    if (['reverted', 'duplicate', 'cancelled-by-owner'].includes(reasonOf(db, f))) continue;
    const at = confirmedAt(db, f)?.at;
    if (at ? confirmed(db, f, { now: at, upto: at, policy }).ok : confirmed(db, f, { now, policy }).ok) continue;
    n++;
  }
  // 2. Confirmed, with the same fault on a holding version since, and no fix open for it.
  for (const f of sure) {
    const merge = mergeOf(db, f), origin = originOf(db, f), at = confirmedAt(db, f).at;
    if (!merge || !origin) continue;
    const later = db.keyed('fault:').filter(e => e.kind === 'fault' && e.at > at && sameFault(origin.body, e.body) && holds(merge.body, { version: e.body.version, commit: e.body.commit }));
    if (later.length && !later.some(e => e.body.fix && e.body.fix !== f && !fixEnded(db, e.body.fix))) n++;
  }
  // 3. Ended unconfirmed with a pass entry.
  for (const f of fixes) if (endOf(db, f)?.body.reason === 'unconfirmed' && passesOf(db, f).length) n++;
  // 4. A ticket still waiting on a fix that is merged and held by the running engine.
  for (const t of db.tickets()) for (const b of t.blockers ?? []) {
    const m = fixes.includes(b) && mergeOf(db, b);
    if (m && !ended(db.ticket(b)) && holds(m.body, state)) n++;
  }
  return n + (sure.length ? 0 : 1);
}

// A later record of the same fault on a version that holds an unconfirmed fix opens that fix again (a fix the owner cancelled or
// closed, or that was reverted or a duplicate, stays as it is). Returns the fix opened, or null.
export function reopenOnReturn(db, adapters, rec) {
  const body = rec?.body ?? rec;
  if (!body?.step) return null;
  for (const f of faultFixes(db)) {
    const end = endOf(db, f), merge = mergeOf(db, f), origin = originOf(db, f);
    if (end?.body.reason !== 'unconfirmed' || !merge || !origin || !sameFault(origin.body, body)) continue;
    if (!holds(merge.body, { version: body.version, commit: body.commit })) continue;
    db.patchEntry(end.key, { reopened: true });
    db.reopen(f, adapters?.tracker?.name ?? null);
    db.addEntry({ ticket: f, kind: 'note', key: K(f, `reopened:${db.now()}`), body: { text: 'The same fault came again on a version that holds the fix: this fix is open again.' } });
    return f;
  }
  return null;
}
