// A fault fix is an ordinary ticket: the merge of its pull request ends it, like any other. What the engine adds is only for the ticket the
// fault stopped, which restarts only on an engine that holds the fix, and for the proof that the fault stays gone. Every fact is an entry
// or a kv row of the work database.
//
// A fault fix is a ticket that a `made` entry keyed `diagnose:` names (src/diagnose.mjs fileFix). Its facts, all entries of kind note:
//   faultmerged:<fix>        the merge: its commit, its files, its pull request, and whether the fix is in another repository than the engine's
//   faultrel:<fix>           the release version that holds the merge commit, once one does
//   faultheld:<fix>          the first look at which the running engine held the fix
//   faultpass:<fix>:<run>    a run of any ticket whose broken step completed after that
// The kv row faultfree:<fix> is '0' from the merge until the running engine holds the fix ('1'): a done fix at '0' still holds the tickets
// that wait on it (src/board-facts.mjs awaitsVersion). No row holds nothing.
// An older board may hold faultreturn: and faultback: entries: the first counts as a return, the second names the round of a fix's facts.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { containsFix, roundKey } from './watch.mjs';
import { sameFault } from './fault-record.mjs';
import { ROOT } from './code-place.mjs';
import { VERSION } from './update.mjs';
import { engineRepo } from './fixes.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { DEFAULT_POLICY } from './policy.mjs';

const K = { merged: 'faultmerged:', rel: 'faultrel:', held: 'faultheld:', pass: 'faultpass:', start: 'faultrelstart:', ret: 'faultreturn:' };
const rk = roundKey;
export const freeKey = fix => `faultfree:${fix}`;

const exact = (db, key) => db.keyed(key).find(e => e.key === key) ?? null;
const put = (db, key, ticket, text, read) => db.addEntry({ ticket, kind: 'note', key, body: { text, read } });

export const faultFixes = db => [...new Set(db.keyed('diagnose:').filter(e => e.kind === 'made' && e.body?.id).map(e => e.body.id))];
// An engine fault fix (a `made` entry keyed diagnose:).
export const isFaultFix = (db, id) => !!id && db.keyed('diagnose:').some(e => e.kind === 'made' && e.body?.id === id);
// The typed records of the faults a fix was filed or joined for.
export const recordsOf = (db, fix) => db.keyed('fault:').filter(e => e.kind === 'fault' && e.body?.fix === fix);

export const mergeOf = (db, fix) => exact(db, `${K.merged}${rk(db, fix)}`);
export const heldOf = (db, fix) => exact(db, `${K.held}${rk(db, fix)}`);

// Whether the running engine holds the merge commit: the checkout holds it (git), the release that holds it is the running version or an
// earlier one, or the fix is in another repository (merged and deployed is enough).
const git = (...a) => promisify(execFile)('git', ['-C', ROOT, ...a], { timeout: 5000 });
const inCheckout = commit => git('merge-base', '--is-ancestor', commit, 'HEAD').then(() => true, () => false);

export function recordMerge(db, fix, { commit, files = [], foreign = false, pr = null, at = db.now() } = {}) {
  if (mergeOf(db, fix)) return mergeOf(db, fix);
  put(db, `${K.merged}${rk(db, fix)}`, fix, `The fix ${fix} merged.`, { commit: commit ?? null, files, foreign: !!foreign, pr, at });
  return mergeOf(db, fix);
}

// At the merge of a fault fix (src/steps.mjs): its facts are written, and until the running engine holds it the fix still holds the tickets
// that wait on it. A fix in another repository holds as soon as it is merged. A read that fails throws, so the step is tried again.
export async function noteFixMerged(db, fix, { hub = null, pr, foreign = false, ...look } = {}) {
  if (!isFaultFix(db, fix) || heldOf(db, fix)) return;
  if (!mergeOf(db, fix)) {
    const commit = (await hub?.mergeCommit?.(pr)) ?? null;
    const files = (await Promise.resolve(hub?.files?.(pr)).catch(() => null)) ?? [];
    recordMerge(db, fix, { commit, files: files.map(f => (typeof f === 'string' ? f : f.path ?? f.filename)).filter(Boolean), foreign, pr });
  }
  if (mergeOf(db, fix).body.read.foreign) await checkHeld(db, fix, { hub, ...look });
  else db.kv(freeKey(fix), '0');
}

// Look at whether the running engine holds the fix. A first yes is written once and sets the flag the router reads. With no release that
// holds the merge, a release is started once and one alarm is raised after fixReleaseHours. Returns true or false.
export async function checkHeld(db, fix, { hub = null, version = VERSION, holds = inCheckout, policy = DEFAULT_POLICY, now = db.now() } = {}) {
  if (heldOf(db, fix)) { db.kv(freeKey(fix), '1'); return true; }
  const m = mergeOf(db, fix);
  if (!m) return false;
  const { foreign, pr } = m.body.read;
  let { commit } = m.body.read;
  if (!commit && !foreign && pr != null) {
    try { commit = (await hub?.mergeCommit?.(pr)) ?? null; } catch { commit = null; }
    if (commit) db.patchEntry(m.key, { read: { ...m.body.read, commit } });
  }
  let via = foreign ? 'merged and deployed' : null, v = exact(db, `${K.rel}${rk(db, fix)}`)?.body?.read?.version ?? null;
  if (!via && commit && await Promise.resolve(holds(commit)).catch(() => false)) via = 'the checkout';
  if (!via && commit && !v) {
    try { v = (await hub?.releaseOf?.(commit)) ?? null; } catch { v = null; }
    if (v) put(db, `${K.rel}${rk(db, fix)}`, fix, `The fix ${fix} is in ${v}.`, { version: v });
  }
  if (!via && v && containsFix(version, v)) via = `version ${version}`;
  if (via) {
    db.tx(() => {
      db.kv(freeKey(fix), '1');
      put(db, `${K.held}${rk(db, fix)}`, fix, `The running engine holds the fix ${fix} (${via}).`, { version, via });
    });
    return true;
  }
  if (!v && commit) {
    // No release holds it: one is started.
    if (!exact(db, `${K.start}${rk(db, fix)}`) && typeof hub?.startRelease === 'function') {
      try { await hub.startRelease(); put(db, `${K.start}${rk(db, fix)}`, fix, `The fix ${fix} merged and no release holds it: a release is started.`, {}); } catch { /* the next look tries again */ }
    }
  }
  // Also when the commit could not be read: the stopped ticket is held all the same, so something must say why.
  if (!v) {
    if (now - m.at >= policy.fixRelease && put(db, `faultrelalarm:${rk(db, fix)}`, fix, `No release holds the fix ${fix}.`, {})) db.alarm({ key: `fix-release:${fix}`, ticket: fix, text: `The fix ${fix} merged, but no release holds it ${Math.round(policy.fixRelease / 3_600_000)} hours later.` });
  }
  return false;
}

// A pass: a run of any ticket completed the broken step after the running engine held the fix. Written once for each run.
export function notePasses(db, fix, { version = VERSION } = {}) {
  const held = heldOf(db, fix);
  if (!held) return 0;
  const steps = [...new Set(recordsOf(db, fix).map(r => r.body?.step).filter(Boolean))], start = `${K.pass}${rk(db, fix)}:`;
  // One read of the completed steps, and nothing for a run that is written already. It walked every run of every ticket for each fix: with 40
  // fixes and 10,000 tickets the engine answered nothing for 8 to 15 seconds each hour (2026-12-30).
  const first = new Map(); // run -> its pass: of two broken steps in one run, the first of the fix's steps counts
  for (const p of db.donePasses(steps, held.at)) if (p.ticket !== fix && !(steps.indexOf(first.get(p.run)?.step) <= steps.indexOf(p.step) && first.has(p.run))) first.set(p.run, p);
  if (!first.size) return 0;
  const known = new Set(db.keyed(start).map(e => e.key));
  let n = 0;
  for (const { run, ticket, step, at } of first.values()) {
    if (!known.has(start + run) && put(db, start + run, fix, `${ticket} completed ${step} on ${version}.`, { fix, step, version, ticket, at })) n++;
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

// An older engine asked the owner what to do with a fix whose fault came back twice. Nothing reads his answer now, so the question closes.
function settleOldAsks(db) {
  for (const fix of faultFixes(db)) {
    const q = db.openQuestion(fix);
    if (!q?.body?.text?.endsWith('what now?') || !db.keyed(`${K.ret}${fix}:`).some(e => e.body?.read?.asked)) continue;
    db.tx(() => {
      db.addEntry({ ticket: fix, kind: 'note', round: q.round, key: `settled:${fix}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: the engine no longer sends a fix back.` } });
      db.refreshStage(fix);
    });
  }
}

// The tracker can show a fix Done while its agent still writes its result: the run is withdrawn before the merge check, so no merge is
// recorded and no flag holds the ticket it stopped. The merged pull request of its branch is looked up once for each such fix. Only a fix
// that ended after the first pass of an engine with this rule: an older done fix holds nothing.
async function findClosedEarly(db, adapters, { at, into, ...look }) {
  const fixes = faultFixes(db);
  if (!fixes.length) return;
  if (!db.keyed('faultsince').length) put(db, 'faultsince', fixes[0], 'From here on, a fix that ends with no merge record is looked up once.', {});
  const since = db.keyed('faultsince')[0].at, flags = db.kvPrefixed(freeKey(''));
  for (const fix of fixes) {
    const t = db.ticket(fix), key = `faultlooked:${fix}`;
    if (t?.stage !== 'done' || flags.has(freeKey(fix)) || mergeOf(db, fix) || exact(db, key) || !db.runsOf(fix).length) continue;
    if (!(db.entries(fix, 'stage').findLast(e => e.body?.stage === 'done')?.at > since)) continue;
    const now = db.now();
    if (now - (at.get(fix) ?? -Infinity) < HELD_LOOK_MS) continue;
    at.set(fix, now);
    const hub = adapters.githubFor?.(t) ?? adapters.github ?? null;
    if (!hub?.branchFacts) continue;
    let facts;
    try { facts = await hub.branchFacts(branchFor(fix, adapters.agent?.branchPrefix)); } catch { continue; }
    const pr = facts.prs.find(p => String(p.state).toLowerCase() === 'merged')?.number;
    if (pr !== undefined) {
      const engine = engineRepo(adapters, into);
      await noteFixMerged(db, fix, { hub, pr, foreign: !!engine && !!t.repo && t.repo !== engine, ...look });
      at.delete(fix); // the pass below looks at it now
    }
    put(db, key, fix, pr === undefined ? `No merged pull request of ${fix} was found.` : `Pull request ${pr} of ${fix} had merged.`, {});
  }
}

// The fixes that ended and wait for the engine to hold them: each is looked at once in HELD_LOOK_MS, with the hub of its own ticket
// (src/controller.mjs). A done fix at '0' with no merge record has nothing to wait for.
export const HELD_LOOK_MS = 10 * 60_000;
const looked = new WeakMap(); // by database, so a new engine looks at once
export async function heldPass(db, adapters = {}, { policy = DEFAULT_POLICY, into = null, ...look } = {}) {
  if (!looked.has(db)) { looked.set(db, new Map()); settleOldAsks(db); }
  const at = looked.get(db);
  await findClosedEarly(db, adapters, { at, into, policy, ...look });
  for (const [key, v] of db.kvPrefixed(freeKey(''))) {
    if (v !== '0') continue;
    const fix = key.slice(freeKey('').length), t = db.ticket(fix);
    if (t?.stage !== 'done') continue;
    if (!mergeOf(db, fix)) {
      db.tx(() => { db.kv(key, '1'); put(db, `${K.held}${fix}:none`, fix, `The fix ${fix} has no merge to wait for.`, {}); });
      continue;
    }
    const now = db.now();
    if (now - (at.get(fix) ?? -Infinity) < HELD_LOOK_MS) continue;
    at.set(fix, now);
    await checkHeld(db, fix, { hub: adapters.githubFor?.(t) ?? adapters.github ?? null, policy, now, ...look });
  }
}

// What the proof of "the fault stays gone" counts: the merged fixes the running engine holds, in a row, newest last, whose broken step ran
// again on a version that holds the fix and whose fault did not return. A fix whose step has not run again is not counted and does not reset
// the count; a return of the fault sets the count to 0.
export function fixesStayedGone(db) {
  const events = [];
  for (const fix of faultFixes(db)) {
    const back = [...db.keyed(`${K.ret}${fix}:`).map(e => e.at), ...againOf(db, fix).map(r => r.at)];
    if (back.length) { events.push({ at: Math.min(...back), good: false }); continue; }
    const passes = db.keyed(`${K.pass}${rk(db, fix)}:`);
    if (mergeOf(db, fix) && heldOf(db, fix) && passes.length) events.push({ at: Math.min(...passes.map(p => p.body.read.at)), good: true });
  }
  events.sort((a, b) => a.at - b.at);
  return events.reduce((n, e) => (e.good ? n + 1 : 0), 0);
}
