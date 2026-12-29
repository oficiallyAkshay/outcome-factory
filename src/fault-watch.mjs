// An engine fault fix is an ordinary ticket and ends at its last merge: nothing holds it open for the deploy or the engine, nothing reverts it
// and no ended fix is opened again. What waits is its broken ticket: the kv row faultfree:<fix> is '0' from the merge and becomes '1' when the
// running engine holds the merge (looked at every tick by `holdMergedFixes`), and only then does the broken ticket go on.
//
// A fault fix is a ticket that a `made` entry keyed `diagnose:` names (src/diagnose.mjs fileFix). Its facts, all entries of kind note:
//   faultmerged:<fix>        the merge: its commit, its files, and whether the fix is in another repository than the engine's
//   faultrel:<fix>           the release version that holds the merge commit, once one does
//   faultheld:<fix>          the first look at which the running engine held the fix (the kv row faultfree:<fix> says the same to the
//                            router and the planner: the broken ticket stops waiting for the fix)
//   faultpass:<fix>:<run>    a run of any ticket whose broken step completed after that (written for every fix: no wait rests on it)
//   faulttest:<fix>          the test the build named in its result (faultTest {file, name})
//   faultend:<fix>           how the fix ended: merged, or a typed reason without a merge
//   faultreopen:<fix>:<n>    a done fix that was opened again (a fault in the rule: `faults --closed-early` lists it)
//   faultreturn:<fix>:<rec>  the same fault came again on a version that holds the fix: the return, and the new fix ticket it filed
// A return files one new fix ticket through the normal fix writer; the ended fix is never reverted, reopened or sent back.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { containsFix, pullOf, roundKey } from './watch.mjs';
import { writeFix } from './fixes.mjs';
import { sameFault } from './fault-record.mjs';
import { ROOT } from './code-place.mjs';
import { VERSION } from './update.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { ended } from './board-facts.mjs';
import { holdReason } from './router.mjs';

export const CLOSE_REASONS = ['reverted', 'duplicate', 'cancelled-by-owner', 'unconfirmed'];
export const WATCHING = 'Waiting for the running engine to hold the fix';
export const END_MERGED = 'merged';
const K = { merged: 'faultmerged:', rel: 'faultrel:', held: 'faultheld:', pass: 'faultpass:', test: 'faulttest:', end: 'faultend:', reopen: 'faultreopen:', start: 'faultrelstart:', ret: 'faultreturn:' };
const rk = roundKey;
export const freeKey = fix => `faultfree:${fix}`;

const exact = (db, key) => db.keyed(key).find(e => e.key === key) ?? null;
const put = (db, key, ticket, text, read) => db.addEntry({ ticket, kind: 'note', key, body: { text, read } });

export const faultFixes = db => [...new Set(db.keyed('diagnose:').filter(e => e.kind === 'made' && e.body?.id).map(e => e.body.id))];
// An engine fault fix (a `made` entry keyed diagnose:): it stays open after its merge and watches.
export const isFaultFix = (db, id) => !!id && db.keyed('diagnose:').some(e => e.kind === 'made' && e.body?.id === id);
// The answer that names the test of a fault fix: the newest that has one (a step that only landed gives none), else the newest done.
export const testAnswer = answers => answers.findLast(v => v?.faultTest) ?? answers.findLast(v => v?.status === 'done') ?? {};
// The typed records of the faults a fix was filed or joined for.
export const recordsOf = (db, fix) => db.keyed('fault:').filter(e => e.kind === 'fault' && e.body?.fix === fix);

export const mergeOf = (db, fix) => exact(db, `${K.merged}${rk(db, fix)}`);
export const heldOf = (db, fix) => exact(db, `${K.held}${rk(db, fix)}`);
// How the fix ended.
export const endOf = (db, fix) => exact(db, `${K.end}${fix}`);
// The typed reason a fault fix ended without a merge, or null.
export function closeReason(db, fix) {
  const reason = endOf(db, fix)?.body?.read?.reason;
  if (CLOSE_REASONS.includes(reason)) return reason;
  const t = db.ticket(fix);
  return t && ended(t) && t.intent === 'cancelled' && reason !== 'confirmed' && reason !== END_MERGED ? 'cancelled-by-owner' : null;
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

// A pass: a run of any ticket completed the broken step after the running engine held the fix. Written once for each run.
export function notePasses(db, fix, { version = VERSION } = {}) {
  const held = heldOf(db, fix);
  if (!held) return 0;
  let n = 0;
  const steps = new Set(recordsOf(db, fix).map(r => r.body?.step).filter(Boolean));
  if (!steps.size) return 0;
  for (const t of db.tickets()) {
    if (t.id === fix) continue;
    for (const run of db.runsOf(t.id)) {
      if (run.ended != null && run.ended < held.at) continue;
      for (const step of steps) {
        const s = db.step(run.id, step);
        if (s?.state !== 'done' || s.at < held.at) continue;
        if (put(db, `${K.pass}${rk(db, fix)}:${run.id}`, fix, `${t.id} completed ${step} on ${version}.`, { fix, step, version, ticket: t.id, at: s.at })) n++;
      }
    }
  }
  return n;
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

// End a fix ticket the engine ended: the typed reason and one comment. A fix with a merge ends done through its report step; any
// other ends cancelled, never done. Written once.
export async function endFix(db, tracker, fix, reason, text, { now = db.now() } = {}) {
  if (endOf(db, fix)) return false;
  put(db, `${K.end}${fix}`, fix, text, { reason, at: now });
  try { await tracker?.comment?.(fix, text, `${K.end}${fix}`); } catch { /* the entry is the record */ }
  if (!['confirmed', END_MERGED].includes(reason)) db.setIntent(fix, 'cancelled', tracker?.name ?? null, { cause: reason, text, by: 'engine' });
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
  if (!await checkHeld(db, fix, { hub, version, holds, policy, now }) && db.kv(freeKey(fix)) == null) db.kv(freeKey(fix), '0');
  notePasses(db, fix, { version });
  await endFix(db, tracker, fix, END_MERGED, 'The fix merged. It ends here; its broken ticket goes on once the running engine holds the merge.', { now });
  return true;
}

// The card of a merged fault fix that the running engine does not hold yet says so.
export function watchingLabel(db, id) {
  return !mergeOf(db, id) || heldOf(db, id) || !isFaultFix(db, id) ? null : WATCHING;
}

// `faults --closed-early`: one entry {id, reason} for each fix that ended wrongly: a fix that ended before its last merge, a done fix that
// was opened again, and a ticket that still waits on a fix the running engine holds (docs/reference/faults.md).
export function closedEarlyList(db) {
  const out = [], done = id => db.ticket(id)?.stage === 'done';
  for (const f of faultFixes(db)) {
    const reason = endOf(db, f)?.body?.read?.reason;
    if (done(f) && !mergeOf(db, f) && !CLOSE_REASONS.includes(reason)) out.push({ id: f, reason: 'ended-before-merge' });
    else if (done(f) && db.keyed(`${K.reopen}${f}:`).length) out.push({ id: f, reason: 'opened-again' });
    // A ticket the running engine's hold still keeps waiting on a fix it holds: the planner and the router would have freed it.
    if (heldOf(db, f) && !done(f)) for (const t of db.tickets()) if ((t.blockers ?? []).includes(f) && !ended(t) && holdReason(db, t)?.open?.includes(f)) out.push({ id: f, reason: 'dependent-still-waiting', waiting: t.id });
  }
  return out;
}
export const closedEarly = (db, opts) => closedEarlyList(db, opts).length;

// How long a wait on a merged fault fix looks again (src/steps.mjs).
export const LANDING_LOOK_MS = 10 * 60_000;

// The same fault on a version that holds an ended fix: no revert, no reopen, no send-back. The return is written once for each record, and
// one new fix ticket is filed through the fix writer, unless the record already has a fix of its own (the normal path filed one). The new
// ticket names the earlier fix and its pull request. Each record is read once.
export async function faultReturns(db, adapters = {}, rules = {}) {
  let n = 0;
  for (const fix of faultFixes(db)) {
    const t = db.ticket(fix);
    if (!t || !heldOf(db, fix) || !mergeOf(db, fix) || !endOf(db, fix)) continue;
    for (const rec of againOf(db, fix)) {
      const key = `${K.ret}${fix}:${rec.key}`;
      if (exact(db, key)) continue;
      const pr = pullOf(db, fix), code = rec.body?.code ?? 'the fault';
      const line = `The fault ${code} came back on ${rec.body?.version ?? 'a version that holds the fix'} after the fix ${fix}${pr ? ` (pull request ${pr})` : ''} merged. Record: ${rec.key}.`;
      let next = rec.body?.fix ?? null;
      if (!next && t.parent && db.ticket(rec.body?.ticket)) {
        try {
          ({ id: next } = await writeFix(db, adapters, 'engine', { ticket: rec.body.ticket, run: rec.body.run ?? rec.key, sid: rec.body.step, error: line,
            found: { kind: code, cause: `The same fault as ${fix}${pr ? `, pull request ${pr}` : ''}, came back after that fix was live. The earlier fix stays done and is not touched.` },
            into: rules.filing?.alarms ?? null, repo: t.repo ?? null, under: t.parent, line: t.line ?? null, fault: code, record: rec.body }));
        } catch (e) { if (!e?.noRecord) throw e; next = null; }
        if (next) {
          db.patchEntry(rec.key, { fix: next });
          const cur = db.ticket(rec.body.ticket);
          if (cur && !ended(cur) && !(cur.blockers ?? []).includes(next)) db.upsertTicket({ id: cur.id, source: cur.source, blockers: [...(cur.blockers ?? []), next] }, { by: 'engine' });
        }
      }
      if (next) try { await adapters.tracker?.comment?.(next, line, `${key}:note`); } catch { /* the entry is the record */ }
      put(db, key, fix, next ? `${line} The new fix is ${next}.` : line, { record: rec.key, next });
      n++;
    }
  }
  return n;
}

// The look at every fault fix that merged and is not held yet, ended or not: when the running engine holds the merge the flag
// faultfree:<fix> is set and the broken ticket goes on. A merge no release holds gets one release started, once (`checkHeld`).
export async function holdMergedFixes(db, adapters = {}, { policy = DEFAULT_POLICY, version = VERSION, holds = inCheckout } = {}) {
  let n = 0;
  for (const fix of faultFixes(db)) {
    const t = db.ticket(fix);
    if (!t || heldOf(db, fix) || !mergeOf(db, fix) || closeReason(db, fix)) continue;
    const hub = adapters.githubFor?.(t) ?? adapters.github ?? null;
    if (await checkHeld(db, fix, { hub, version, holds, policy })) { notePasses(db, fix, { version }); n++; }
  }
  return n;
}

// The passes of every fix the running engine holds, for open and closed fixes: a pass is a completed run of the broken step on any ticket
// on a version that holds the fix. Looked at once an hour; each run is written once.
export const PASS_LOOK_MS = 3_600_000;
export function notePassesAll(db, { version = VERSION } = {}) {
  const last = Number(db.kv('faultpasslook') ?? 0);
  if (db.now() - last < PASS_LOOK_MS) return 0;
  db.kv('faultpasslook', String(db.now()));
  let n = 0;
  for (const fix of faultFixes(db)) if (heldOf(db, fix)) n += notePasses(db, fix, { version });
  return n;
}

// What the proof of "the fault stays gone" counts: the fault fixes in a row, newest last, whose broken step ran again on a version that holds
// the fix and whose fault did not return. A closed fix with no pass is not counted and does not reset the count; a return of the fault
// sets the count to 0.
export function fixesStayedGone(db) {
  const events = [];
  for (const fix of faultFixes(db)) {
    const back = [...db.keyed(`${K.ret}${fix}:`).map(e => e.at), ...againOf(db, fix).map(r => r.at)];
    if (back.length) { events.push({ at: Math.min(...back), good: false }); continue; }
    const passes = db.keyed(`${K.pass}${rk(db, fix)}:`);
    if (endOf(db, fix) && passes.length) events.push({ at: Math.min(...passes.map(p => p.body.read.at)), good: true });
  }
  events.sort((a, b) => a.at - b.at);
  return events.reduce((n, e) => (e.good ? n + 1 : 0), 0);
}
