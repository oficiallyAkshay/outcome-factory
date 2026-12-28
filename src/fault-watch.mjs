// The watch of an engine fault fix: it stays open after its merge until the fault is shown gone. No agent runs and no slot is held:
// the wait is the deploy wait of the build runbook (src/steps.mjs github.deploy.done), looked at again every recheck, so a restart
// keeps it (every fact is an entry or a kv row of the work database).
//
// A fault fix is a ticket that a `made` entry keyed `diagnose:` names (src/diagnose.mjs fileFix). Its facts, all entries of kind note:
//   faultmerged:<fix>        the merge: its commit, its files, and whether the fix is in another repository than the engine's
//   faultrel:<fix>           the release version that holds the merge commit, once one does
//   faultheld:<fix>          the first look at which the running engine held the fix (the kv row faultfree:<fix> says the same to the
//                            router and the planner: the broken ticket stops waiting for the fix)
//   faultpass:<fix>:<run>    a run of the broken ticket whose broken step completed after that
//   faulttest:<fix>          the test the build named in its result (faultTest {file, name})
//   faultend:<fix>           how the fix ended: confirmed, or a typed reason without confirmation
//   faultreopen:<fix>:<n>    the fix opened again by a later same fault
// Confirmed is computed by `confirmation` from these typed fields and never from a stored yes.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { containsFix, revertFixes, pullOf, fixedBy, watchFixIds, roundKey, namedTest, isWatchFix, setFinding } from './watch.mjs';
import { ask } from './questions.mjs';
import { sameFault } from './fault-record.mjs';
import { ROOT } from './code-place.mjs';
import { VERSION } from './update.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { ended } from './board-facts.mjs';
import { holdReason } from './router.mjs';
import { DAY } from './time.mjs';

export const CLOSE_REASONS = ['reverted', 'duplicate', 'cancelled-by-owner', 'unconfirmed'];
export const WATCHING = 'Watching that the fault stays gone';
export const UNCONFIRMED = 'Unconfirmed: the broken step did not run';
const K = { merged: 'faultmerged:', rel: 'faultrel:', held: 'faultheld:', pass: 'faultpass:', test: 'faulttest:', end: 'faultend:', reopen: 'faultreopen:', start: 'faultrelstart:', back: 'faultback:', ret: 'faultreturn:' };
const rk = roundKey;
export const roundOf = (db, fix) => db.keyed(`${K.back}${fix}:`).length;
export const freeKey = fix => `faultfree:${fix}`;

const exact = (db, key) => db.keyed(key).find(e => e.key === key) ?? null;
const put = (db, key, ticket, text, read) => db.addEntry({ ticket, kind: 'note', key, body: { text, read } });

export const faultFixes = db => [...new Set([...db.keyed('diagnose:').filter(e => e.kind === 'made' && e.body?.id).map(e => e.body.id), ...watchFixIds(db)])];
// An engine fault fix (a `made` entry keyed diagnose:) or the fix of a watcher's finding: both stay open after their merge and watch.
export const isFaultFix = (db, id) => !!id && (db.keyed('diagnose:').some(e => e.kind === 'made' && e.body?.id === id) || isWatchFix(db, id));
// The answer that names the test of a fault fix: the newest that has one (a step that only landed gives none), else the newest done.
export const testAnswer = answers => answers.findLast(v => v?.faultTest) ?? answers.findLast(v => v?.status === 'done') ?? {};
// The typed records of the faults a fix was filed or joined for.
export const recordsOf = (db, fix) => db.keyed('fault:').filter(e => e.kind === 'fault' && e.body?.fix === fix);

export const mergeOf = (db, fix) => exact(db, `${K.merged}${rk(db, fix)}`);
export const heldOf = (db, fix) => exact(db, `${K.held}${rk(db, fix)}`);
const reopens = (db, fix) => db.keyed(`${K.reopen}${fix}:`);
// How the fix ended, unless it was opened again since.
export function endOf(db, fix) {
  const e = exact(db, `${K.end}${fix}`);
  return e && !reopens(db, fix).some(r => r.at >= e.at) ? e : null;
}
// The typed reason a fault fix ended without confirmation, or null.
export function closeReason(db, fix) {
  const reason = endOf(db, fix)?.body?.read?.reason;
  if (CLOSE_REASONS.includes(reason)) return reason;
  const t = db.ticket(fix);
  return t && ended(t) && t.intent === 'cancelled' && reason !== 'confirmed' ? 'cancelled-by-owner' : null;
}

// Whether the running engine holds the merge commit: the checkout holds it (git), the release that holds it is the running version or an
// earlier one, or the fix is in another repository (merged and deployed is enough).
const git = (...a) => promisify(execFile)('git', ['-C', ROOT, ...a], { timeout: 5000 });
const inCheckout = commit => git('merge-base', '--is-ancestor', commit, 'HEAD').then(() => true, () => false);

export async function recordMerge(db, fix, { commit, files = [], foreign = false, at = db.now() } = {}) {
  if (mergeOf(db, fix)) return mergeOf(db, fix);
  put(db, `${K.merged}${rk(db, fix)}`, fix, `The fix ${fix} merged: ${WATCHING}.`, { commit: commit ?? null, files, foreign: !!foreign, at });
  return mergeOf(db, fix);
}
export const recordTest = (db, fix, test) => {
  if (test && typeof test.file === 'string' && typeof test.name === 'string') put(db, `${K.test}${rk(db, fix)}`, fix, `The fault test is ${test.file}: ${test.name}.`, { file: test.file, name: test.name });
};

// Look at whether the running engine holds the fix. A first yes is written once and sets the flag the router reads. With no release that
// holds the merge, a release is started once and one alarm is raised after fixReleaseHours. Returns true or false.
export async function checkHeld(db, fix, { hub = null, version = VERSION, holds = inCheckout, policy = DEFAULT_POLICY, now = db.now() } = {}) {
  if (heldOf(db, fix)) { db.kv(freeKey(fix), '1'); return true; }
  const m = mergeOf(db, fix);
  if (!m) return false;
  const { commit, foreign } = m.body.read;
  let via = foreign ? 'merged and deployed' : null, v = exact(db, `${K.rel}${rk(db, fix)}`)?.body?.read?.version ?? null;
  if (!via && commit && await Promise.resolve(holds(commit)).catch(() => false)) via = 'the checkout';
  if (!via && commit && !v) {
    try { v = (await hub?.releaseOf?.(commit)) ?? null; } catch { v = null; }
    if (v) put(db, `${K.rel}${rk(db, fix)}`, fix, `The fix ${fix} is in ${v}.`, { version: v });
  }
  if (!via && v && containsFix(version, v)) via = `version ${version}`;
  if (via) {
    put(db, `${K.held}${rk(db, fix)}`, fix, `The running engine holds the fix ${fix} (${via}).`, { version, via });
    db.kv(freeKey(fix), '1');
    return true;
  }
  if (!v && commit) {
    if (!exact(db, `${K.start}${rk(db, fix)}`) && typeof hub?.startRelease === 'function') {
      try { await hub.startRelease(); put(db, `${K.start}${rk(db, fix)}`, fix, `The fix ${fix} merged and no release holds it: a release is started.`, {}); } catch { /* the next look tries again */ }
    }
    if (now - m.at >= policy.fixRelease && put(db, `faultrelalarm:${rk(db, fix)}`, fix, `No release holds the fix ${fix}.`, {})) db.alarm({ key: `fix-release:${fix}`, ticket: fix, text: `The fix ${fix} merged, but no release holds it ${Math.round(policy.fixRelease / 3_600_000)} hours later.` });
  }
  return false;
}

// A pass: a run of the broken ticket completed the broken step after the running engine held the fix. Written once for each run.
export function notePasses(db, fix, { version = VERSION } = {}) {
  const held = heldOf(db, fix);
  if (!held) return 0;
  let n = 0;
  for (const rec of recordsOf(db, fix)) {
    const { ticket, step } = rec.body;
    if (!ticket || !step) continue;
    for (const run of db.runsOf(ticket)) {
      const s = db.step(run.id, step);
      if (s?.state !== 'done' || s.at < held.at) continue;
      if (put(db, `${K.pass}${rk(db, fix)}:${run.id}`, fix, `${ticket} completed ${step} on ${version}.`, { fix, step, version, ticket, at: s.at })) n++;
    }
  }
  return n;
}

// Is the fix confirmed? One function of typed fields: a pass on a holding version; faultQuietHours since that pass; no same fault on a
// holding version since the merge; the named test among the merged files. `upTo` limits the records read (a fix that ended).
export function confirmation(db, fix, { now = db.now(), policy = DEFAULT_POLICY, upTo = Infinity } = {}) {
  if (isWatchFix(db, fix)) return watchedConfirmation(db, fix, { now, upTo });
  const m = mergeOf(db, fix), held = heldOf(db, fix), miss = [];
  const passes = db.keyed(`${K.pass}${rk(db, fix)}:`).filter(e => e.body?.read?.at <= upTo);
  const first = passes.length ? Math.min(...passes.map(p => p.body.read.at)) : null;
  const test = exact(db, `${K.test}${rk(db, fix)}`)?.body?.read;
  if (!m) miss.push('not merged');
  if (!held) miss.push('the running engine does not hold the fix');
  if (first == null) miss.push('no pass of the broken step');
  else if (Math.min(now, upTo) - first < policy.faultQuiet) miss.push('the quiet time has not passed');
  const again = againOf(db, fix, upTo);
  if (again.length) miss.push('the same fault came again on a version that holds the fix');
  if (!test || !(m?.body?.read?.files ?? []).includes(test.file)) miss.push('the named test is not among the merged files');
  return { ok: !miss.length, miss, passes: passes.length, hours: first == null ? 0 : Math.floor((Math.min(now, upTo) - first) / 3_600_000), version: held?.body?.read?.version ?? null };
}
// A watcher's fix: confirmed when an install ran a version that holds it, the window of fixStopHours passed with no sighting (the watch
// writes the held entry, src/watch.mjs heldFixes), and the named test is among the merged files.
function watchedConfirmation(db, fix, { now, upTo }) {
  const fs = fixedBy(db, fix), miss = [];
  const ran = fs.flatMap(([w, f]) => db.keyed(`fixran:${w}:${f.fingerprint}:`).filter(e => e.body?.read?.at <= upTo));
  const held = fs.length && fs.every(([w, f]) => f.state === 'fixed' && db.keyed(`fixheld:${w}:${f.fingerprint}:`).length);
  if (!mergeOf(db, fix)) miss.push('not merged');
  if (!ran.length) miss.push('no install ran a version that holds the fix');
  if (!held) miss.push('the window with no sighting has not passed');
  if (!namedTest(db, fix)) miss.push('the named test is not among the merged files');
  const first = ran.length ? Math.min(...ran.map(e => e.body.read.at)) : null;
  return { ok: !miss.length, miss, passes: ran.length, hours: first == null ? 0 : Math.floor((Math.min(now, upTo) - first) / 3_600_000), version: fs[0]?.[1]?.fixedIn ?? null };
}
// The records of the same fault as the fix's own that came after the running engine held the fix.
function againOf(db, fix, upTo = Infinity) {
  const held = heldOf(db, fix), mine = recordsOf(db, fix).map(r => r.body);
  if (!held) return [];
  // A record names the version it came from: with the release of the fix known, a version before it does not hold the fix and counts for nothing.
  const rel = exact(db, `${K.rel}${rk(db, fix)}`)?.body?.read?.version ?? null;
  const holds = v => !rel || !v || containsFix(v, rel);
  return db.keyed('fault:').filter(e => e.kind === 'fault' && e.body?.fix !== fix && e.at > held.at && e.at <= upTo && holds(e.body?.version) && mine.some(b => sameFault(b, e.body)));
}

// End a fix ticket the engine ended: the typed reason and one comment. A confirmed fix closes through its report step; any other
// ends cancelled, never done. Written once.
export async function endFix(db, tracker, fix, reason, text, { now = db.now() } = {}) {
  if (endOf(db, fix)) return false;
  // A fix is never closed as confirmed before the fault is shown gone: the step ran, the quiet hours passed and the fault did not return.
  if (reason === 'confirmed' && earlyReason(db, fix, { now })) return false;
  put(db, `${K.end}${fix}`, fix, text, { reason, at: now });
  try { await tracker?.comment?.(fix, text, `${K.end}${fix}`); } catch { /* the entry is the record */ }
  if (reason !== 'confirmed') db.setIntent(fix, 'cancelled', tracker?.name ?? null, { cause: reason, text, by: 'engine' });
  return true;
}

const ticketIds = text => [...String(text ?? '').matchAll(/\b[A-Z][A-Z0-9]*-\d+\b/g)].map(m => m[0]);

// One look at a fault fix whose pull request merged (or that made no change): the wait of the deploy step calls it. Returns true when
// the watch is over and the run may go on to its report, false to look again later.
export async function watchFix(db, { ticket, hub = null, tracker = null, pr = null, outputs = {}, foreign = false, policy = DEFAULT_POLICY, now = db.now(), version = VERSION, holds = inCheckout } = {}) {
  const fix = ticket.id;
  if (endOf(db, fix)) return true;
  if (pr == null) {
    // No pull request: the change is held by another ticket this one names (that one is watched), or there is none.
    const said = Object.values(outputs).map(v => v?.result).filter(Boolean).join(' ');
    const other = ticketIds(said).find(id => id !== fix && isFaultFix(db, id));
    if (other) await endFix(db, tracker, fix, 'duplicate', `Closed as a duplicate: ${other} holds the change and is watched.`, { now });
    else await endFix(db, tracker, fix, 'unconfirmed', 'Unconfirmed: the fix changed nothing, so nothing could be watched.', { now });
    return true;
  }
  if (!mergeOf(db, fix)) {
    let commit = null, files = [];
    try { commit = await hub?.mergeCommit?.(pr); } catch { /* read again at the next look */ }
    try { files = (await hub?.files?.(pr)) ?? []; } catch { /* read again at the next look */ }
    await recordMerge(db, fix, { commit, files: files.map(f => (typeof f === 'string' ? f : f.path ?? f.filename)).filter(Boolean), foreign, at: now });
  }
  const test = Object.values(outputs).findLast(v => v?.faultTest)?.faultTest;
  if (!exact(db, `${K.test}${rk(db, fix)}`)) recordTest(db, fix, test);
  await checkHeld(db, fix, { hub, version, holds, policy, now });
  // The owner skipped the finding or stopped the watch: the watching fix closes with his reason.
  const fs = fixedBy(db, fix).map(x => x[1]);
  if (fs.length && fs.every(f => ['skipped', 'dropped'].includes(f.state))) {
    await endFix(db, tracker, fix, 'cancelled-by-owner', 'Closed: the owner skipped the finding or stopped the watch.', { now });
    return true;
  }
  if (!fs.length) notePasses(db, fix, { version });
  const c = confirmation(db, fix, { now, policy });
  if (c.ok) {
    await endFix(db, tracker, fix, 'confirmed', `Confirmed: the fault stayed gone on ${c.version ?? 'the running engine'} for ${c.hours} hours after the broken step passed (${c.passes} ${c.passes === 1 ? 'pass' : 'passes'}).`, { now });
    return true;
  }
  const since = Math.max(mergeOf(db, fix).body.read.at ?? mergeOf(db, fix).at, ...reopens(db, fix).map(r => r.at));
  if (!c.passes && now - since >= policy.faultUnconfirmedDays * DAY) {
    await endFix(db, tracker, fix, 'unconfirmed', `${UNCONFIRMED}: no pass in ${policy.faultUnconfirmedDays} days.`, { now });
    return true;
  }
  return false;
}

// A fix the engine ended (confirmed or unconfirmed) is opened again by a later same fault on a version that holds it, with no revert. Owner closes and cancels reopen nothing.
export function reopenAgain(db, tracker = null) {
  let n = 0;
  for (const fix of faultFixes(db)) {
    const e = endOf(db, fix);
    const why = e?.body?.read?.reason;
    if ((why !== 'unconfirmed' && why !== 'confirmed') || !heldOf(db, fix)) continue;
    const again = againOf(db, fix).find(r => r.at > e.at);
    if (!again) continue;
    if (why === 'confirmed' ? db.reopenDone(fix, tracker?.name ?? null, { by: 'engine' }) : db.reopen(fix, tracker?.name ?? null)) { put(db, `${K.reopen}${fix}:${again.key}`, fix, `The same fault came again: ${fix} is open again.`, { record: again.key }); n++; }
  }
  return n;
}

// Why a fix may not close as confirmed, as a typed reason, or null when it may: the broken step never ran after the merge, less than
// faultQuietHours passed since it ran, or the same fault came again on a version that holds the fix.
export function earlyReason(db, fix, { now = db.now(), policy = DEFAULT_POLICY } = {}) {
  const c = confirmation(db, fix, { now, policy });
  if (c.ok) return null;
  if (c.miss.includes('the same fault came again on a version that holds the fix')) return 'fault-returned';
  if (c.miss.includes('no pass of the broken step') || c.miss.includes('no install ran a version that holds the fix')) return 'step-never-ran';
  if (c.miss.includes('the quiet time has not passed') || c.miss.includes('the window with no sighting has not passed')) return 'under-quiet-hours';
  return 'not-confirmed';
}

// `faults --closed-early`: one entry {id, reason} for each wrongly closed fix (docs/reference/faults.md).
export function closedEarlyList(db, { policy = DEFAULT_POLICY, now = db.now() } = {}) {
  const fixes = faultFixes(db), done = id => db.ticket(id)?.stage === 'done';
  const confirmed = fixes.filter(f => done(f) && (endOf(db, f)?.body?.read?.reason === 'confirmed' || confirmation(db, f, { now, policy }).ok));
  const doneAt = f => endOf(db, f)?.body?.read?.at ?? db.keyed('diagnose:').find(e => e.kind === 'made' && e.body?.id === f)?.at ?? 0;
  const since = confirmed.length ? Math.min(...confirmed.map(doneAt)) : null;
  const out = [];
  for (const f of fixes) {
    const e = endOf(db, f), reason = e?.body?.read?.reason;
    if (done(f) && since != null && doneAt(f) >= since && !confirmed.includes(f) && !['reverted', 'duplicate', 'cancelled-by-owner'].includes(reason)) out.push({ id: f, reason: earlyReason(db, f, { now, policy }) ?? 'not-confirmed' });
    else if (confirmed.includes(f) && reason === 'confirmed' && againOf(db, f).some(r => r.at > e.at) && ended(db.ticket(f))) out.push({ id: f, reason: 'fault-returned' });
    else if (reason === 'unconfirmed' && db.keyed(`${K.pass}${rk(db, f)}:`).length) out.push({ id: f, reason: 'ended-unconfirmed-with-pass' });
    // A ticket the running engine's hold still keeps waiting on a fix it holds: the planner and the router would have freed it.
    if (heldOf(db, f) && !done(f)) for (const t of db.tickets()) if ((t.blockers ?? []).includes(f) && !ended(t) && holdReason(db, t)?.open?.includes(f)) out.push({ id: f, reason: 'dependent-still-waiting', waiting: t.id });
  }
  return out;
}
export const closedEarly = (db, opts) => closedEarlyList(db, opts).length;

// The card of a merged fault fix that is still watched says so, in place of the deploy wait it sits in.
export const watchingLabel = (db, id) => (mergeOf(db, id) && !endOf(db, id) ? WATCHING : null);

const SENDBACKS = 2;
// A fix with the fault back on a version that holds it: the fix is reverted (the revert merges without the owner), then the same ticket goes
// back to its build behind the revert, with the new record as its instruction. After two send-backs the owner is asked. A fix that ended
// is opened again by `reopenAgain`; a fix the owner closed or cancelled changes nothing. Each record is read once.
export async function faultReturns(db, adapters = {}) {
  let n = 0;
  for (const fix of faultFixes(db)) {
    const t = db.ticket(fix);
    if (!t || !heldOf(db, fix) || endOf(db, fix) || ended(t) || !mergeOf(db, fix)) continue;
    for (const rec of againOf(db, fix)) {
      const key = `${K.ret}${fix}:${rec.key}`;
      if (exact(db, key)) continue;
      const sent = db.keyed(`${K.back}${fix}:`).length, code = rec.body?.code ?? 'the fault';
      if (sent >= SENDBACKS) {
        ask(db, fix, { text: `The fault ${code} came back again after the fix ${fix} was sent back ${sent} times: what now?`, class: 'owner', need: { kind: 'step', step: rec.body?.step ?? 'build/merged' }, suggestion: 'Leave the fix stopped',
          choices: [{ label: 'Leave the fix stopped', description: 'The fix stays stopped and its broken ticket stays held until you decide.' }, { label: 'Send the fix back once more', description: 'The fix is reverted and built again with the newest record.' }],
          evidence: [`cause code ${code} on ${rec.body?.version ?? 'a version that holds the fix'}`] });
        put(db, key, fix, `The fault ${code} came back after ${sent} send-backs: the owner is asked.`, { asked: true });
        n++; continue;
      }
      const m = mergeOf(db, fix).body.read, held = heldOf(db, fix).body.read;
      const reverts = pullOf(db, fix) ? await revertFixes(db, fix, [{ fingerprint: code, fix, fixedIn: m.commit ?? held.version, state: rec.body?.version ?? null }], adapters).catch(e => { return []; }) : [];
      const revert = reverts[0]?.id ?? null;
      const text = [`The fault ${code} came back on ${rec.body?.version ?? 'a version that holds the fix'} after this fix merged.`,
        revert ? `The fix was reverted by ${revert}; build the change again so the cause is gone.` : 'No pull request could be found to revert, so there is no revert; build the change again so the cause is gone.',
        `New record: ${rec.key}${rec.body?.place?.file ? ` (${rec.body.place.file})` : ''}.`].join('\n');
      sendFixBack(db, fix, { revert, record: rec.key, text, then: () => put(db, key, fix, `The fault ${code} came back: the fix is sent back${revert ? ` behind ${revert}` : ' with no revert'}.`, { revert }) });
      n++;
    }
  }
  return n;
}

// A fix ticket for a landing (its fault record names a step that lands a pull request) closes only when that pull request is merged or
// closed. One that ended while the pull request is open with a failed check goes back to its build, with the failing checks as its
// instruction. Each fix is looked at once in LANDING_LOOK_MS, and once the pull request is merged or closed, never again.
export const LANDING_LOOK_MS = 10 * 60_000;
export async function landingFixReturns(db, adapters = {}) {
  let n = 0;
  for (const fix of faultFixes(db)) {
    const t = db.ticket(fix);
    if (!t || !ended(t) || db.kv(`landlook:${fix}`) === 'over') continue;
    const rec = recordsOf(db, fix).find(r => /(^|\/)landed$/.test(r.body?.step ?? '') && r.body?.ticket);
    if (!rec) continue;
    const { ticket: broke, step } = rec.body, last = Number(db.kv(`landlook:${fix}`) ?? 0);
    if (db.now() - last < LANDING_LOOK_MS) continue;
    db.kv(`landlook:${fix}`, String(db.now()));
    if (db.runsOf(broke).some(r => db.step(r.id, step)?.state === 'done')) { db.kv(`landlook:${fix}`, 'over'); continue; }
    const run = db.runsOf(broke).findLast(r => db.pr(r.id)), pr = run && db.pr(run.id), bt = db.ticket(broke);
    if (!pr || !bt) continue;
    const hub = adapters.githubFor?.(bt) ?? adapters.github;
    const p = await Promise.resolve(hub?.pr?.(pr)).catch(() => null);
    if (!p) continue;
    if (p.state !== 'open') { db.kv(`landlook:${fix}`, 'over'); continue; }
    const failing = p.checks?.failing ?? [];
    if (!failing.length) continue;
    const key = `landback:${fix}:${db.keyed(`${K.back}${fix}:`).length + 1}`;
    if (exact(db, key)) continue;
    const text = `This fix ticket closed while pull request ${pr} of ${broke} is still open and its check still fails: ${failing.join(', ')}${p.checks.ran?.length ? ` (run ${p.checks.ran.join(', ')})` : ''}. A fix for a landing closes only when that pull request is merged or closed. Build the change again so the check passes.`;
    const opened = t.stage === 'done' ? db.reopenDone(fix, adapters.tracker?.name ?? null, { by: 'engine' }) : db.reopen(fix, adapters.tracker?.name ?? null);
    if (!opened) continue;
    sendFixBack(db, fix, { record: key.slice(`landback:${fix}:`.length), text, then: () => put(db, key, fix, `The fix closed with the pull request ${pr} still red: it is sent back to its build.`, { pr, failing }) });
    n++;
  }
  return n;
}

// Send the fix ticket back to its build behind the revert (when there is one), with `text` as the instruction. A new round of its facts
// starts. Done once for each record; a restart finds the entries and finishes whatever is missing.
export function sendFixBack(db, fix, { revert = null, record, text, then = null }) {
  const t = db.ticket(fix);
  db.tx(() => {
    if (!exact(db, `${K.back}${fix}:${record}`)) {
      put(db, `${K.back}${fix}:${record}`, fix, text, { record, revert });
      db.addEntry({ ticket: fix, kind: 'instruction', key: `faultinstr:${fix}:${record}`, body: { text } });
    }
    const run = db.runsOf(fix).at(-1);
    if (run) for (const s of db.runSteps(run.id)) if (/(^|\/)(make|check|pagereview|pagecheck|push|pr|arm|merged|deployed|report)$/.test(s.id)) db.setStep(run.id, s.id, 'redo');
    if (revert && !(t.blockers ?? []).includes(revert)) db.upsertTicket({ id: fix, source: t.source, blockers: [...(t.blockers ?? []), revert] }, { by: 'engine' });
    db.kv(freeKey(fix), '0');
    then?.();
  });
}
// A watched fix that ended (confirmed or unconfirmed) is opened again when its finding or fault comes back on a version that holds it.
// No revert. Returns true when it opened. A fix the owner closed or cancelled is left.
export function reopenFix(db, fix, tracker = null, record = 'again') {
  const e = endOf(db, fix), why = e?.body?.read?.reason;
  if (!e || (why !== 'confirmed' && why !== 'unconfirmed')) return false;
  const opened = why === 'confirmed' ? db.reopenDone(fix, tracker?.name ?? null, { by: 'engine' }) : db.reopen(fix, tracker?.name ?? null);
  if (opened) put(db, `${K.reopen}${fix}:${record}`, fix, `The same fault came again: ${fix} is open again.`, { record });
  return !!opened;
}

// Findings of a watcher seen again on a version that holds their fix: a closed fix opens again with no revert; an open one goes back to
// its build behind its revert (a placed finding) or with no revert, until it was sent back twice (then the finding is asked again, as
// before). Returns the fingerprints that no question is asked for.
export function backToBuild(db, watcher, items, revertIds = new Map(), tracker = null) {
  const sent = new Set();
  for (const it of items) {
    const t = db.ticket(it.fix);
    if (!t) continue;
    const record = `${it.fingerprint}:${it.state ?? ''}`;
    if (ended(t)) {
      if (reopenFix(db, it.fix, tracker, record)) { setFinding(db, watcher, it.fingerprint, { state: 'fixing', fix: it.fix }); sent.add(it.fingerprint); }
      continue;
    }
    if (roundOf(db, it.fix) >= SENDBACKS) continue;
    const revert = revertIds.get(it.fingerprint) ?? null;
    sendFixBack(db, it.fix, { revert, record, text: `The finding ${it.fingerprint} still shows${it.state ? ` on ${it.state}` : ''}, a version that holds this fix.${revert ? ` ${revert} reverts the fix; build the change again so the cause is gone.` : ' There is no revert; build the change again with the new sightings.'}` });
    setFinding(db, watcher, it.fingerprint, { state: 'fixing', fix: it.fix });
    sent.add(it.fingerprint);
  }
  return sent;
}
