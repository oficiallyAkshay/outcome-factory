// A red main repairs itself. The events the engine already gets for a finished check are the only read: an event of
// a run on the base branch of a repository with a required check asks the host for the newest finished result of the required checks
// (the newest commit with a finished, not cancelled run, at most 20 back), though newer commits are still waiting (nothing polls).
//  - Failed: the failed jobs run again once. Passed on that rerun: the test is recorded as flaky with the link to the run; a test flaky
//    FLAKY.count times in FLAKY.days days files the repair ticket, as does a rerun that fails again. A test file that passed on the second
//    try inside its own job (a warning on the check, hub.unstableTests) counts the same.
//  - One open repair ticket (Urgent, the role main-repair) for a repository at a time: a new failure is added to it. It holds the failed
//    tests, the last lines of the log, the last commit that passed and each merge since, with its ticket. When a newer commit passes before
//    its build starts, the ticket closes itself; when a rerun of the failed commit passes it closes too, unless its build has an open pull request.
//  - The required checks are the repository's `requiredCheck` setting, else the ones GitHub names for the base branch (a day's answer, the
//    hub's requiredChecks). Main is red when any failed and passes when all passed. A repository with none is named once in the status
//    (offRepos): the repair is off for it.
//  - A main that was red before the engine looked (a restart, or runs that ended before this code was live) is read once at start and
//    while the repository has a live run (lookMain, src/controller.mjs mainLooks): once in SAME_TIP_MS, and once in LOOK_GAP_MS while main is
//    red, its tip has no finished result of its own or no tip is known; never once for each ticket. With no open repair ticket it files one at once.
//    A ticket a person filed by hand with the role main-repair counts as that ticket: the record names it and no second one is filed.
//  - The culprit answer (OSS-4736): the workflow culprit.yml names the commit that broke main in an annotation of its run. The repair is
//    filed at once and never waits for it. When the answer is there (at filing, at the run's event, or at a look) its paragraph becomes
//    the first paragraph of the ticket's text, once; a newer failed commit's answer replaces it (hub.culpritAnswer, writeAnswer).
//    The record keeps the failed commit of an open repair (repairSha) after a pass ends the red mark, so a late answer is still read
//    and written, and a late "did not repeat" closes the ticket (clearLate).
//  - A red main holds no merge: a pull request whose own checks passed merges. The repair is the next pull request, first in line.
//  - A pull request that fails as main does goes to its agent once. When it still fails that way, its run waits with no agent (waitMain,
//    src/steps.mjs), and when main passes its agent is started again, to merge main in (mainPassed).
import { guarded, SKIPPED } from './refused-call.mjs';
import { ENGINE_ROLE, engineLine } from './filing-check.mjs';
import { ended } from './board-facts.mjs';
import { ticketOf, isCulpritRun, PASSED } from '../adapters/github.mjs';
import { ticketOfPull } from './pull-record.mjs';
import { writeStatus, STOP_WHY } from './status-write.mjs';
import { reEscape } from './text.mjs';

export const REPAIR_ROLE = 'main-repair';
export const FLAKY = Object.freeze({ count: 3, days: 7 });
export const LOOK_GAP_MS = 60_000;
export const SAME_TIP_MS = 60 * 60_000; // a tip that stays is read again after this long, for a finished check no event told about
export const isRepair = t => (t?.roles ?? []).includes(REPAIR_ROLE);
const LOG_CHARS = 3000;
export const RULED = Object.freeze({ days: 3, count: 8 });

// The required checks of a hub: what it reads from GitHub or the setting, as a list (a hub with no such read has only the setting).
export const checksOf = async hub => (hub?.requiredChecks ? await hub.requiredChecks() : hub?.requiredCheck ? [hub.requiredCheck] : []);

const OFF = 'mainred:off';
// Reads each hub's required checks and keeps the repositories with none, for the status. A repository whose read failed is left out.
export async function watchRequired(db, hubs) {
  const off = [];
  for (const hub of hubs ?? []) {
    if (!hub?.slug) continue;
    // A repository whose read is refused is read once, then skipped while the settings and the engine start stay the same (src/refused-call.mjs); unread is not named.
    try { const got = await guarded(db, { name: 'required-checks', target: String(hub.slug), settings: hub.slug, named: true }, () => (hub.requiredRead ? hub.requiredRead() : checksOf(hub))); if (got !== SKIPPED && !got.length) off.push(String(hub.slug)); } catch { /* unread: not named */ }
  }
  db.kvJson(OFF, off.sort());
  return off;
}
export const offRepos = db => { try { return (db.kvJson(OFF) ?? []); } catch { return []; } };
export const offLine = off => (off.length ? `repair of a red main off (no required check on GitHub and no requiredCheck setting): ${off.join(', ')}` : null);

const keyOf = slug => `mainred:${String(slug).toLowerCase()}`;
const load = (db, slug) => {
  let s = null;
  try { s = db.kvJson(keyOf(slug)); } catch {}
  return { red: false, ticket: null, rerun: null, flaky: [], ...s };
};
const save = (db, slug, s) => db.kvJson(keyOf(slug), s);

// Closes a repair ticket that has nothing left to do, with `why` as its comment. A started build keeps it when `builtStays`; else only
// a build with an open pull request keeps it (that pull request merges as any other).
async function closeRepair(ctx, s, res, why, { builtStays }) {
  const { db, hub } = ctx, t = s.ticket && db.ticket(s.ticket);
  if (!t || ended(t)) return;
  const runs = db.runsOf(t.id);
  if (runs.length) {
    if (builtStays) return;
    const open = new Set(((await hub.openPrs?.(ctx.prefix ?? 'of/').catch(() => null)) ?? []).map(x => Number(x?.number ?? x)));
    if (runs.some(r => { const n = db.pr(r.id); return n && (hub.openPrs ? open.has(Number(n)) : true); })) return;
  }
  // A listed close: nothing left to do, because main passes again. The write posts its comment first, once; a tracker with no status write gets the comment alone.
  if (ctx.tracker?.moveTo) {
    try { await writeStatus({ db, tracker: ctx.tracker, id: t.id, status: 'Canceled', cause: 'nothing left', text: why, ref: res.sha, current: await ctx.tracker.read?.(t.id) }); } catch (e) { faulted(ctx, `close ${t.id}`)(e); }
  } else { try { await ctx.tracker?.comment?.(t.id, why, `mainred:close:${t.id}:${res.sha}`); } catch (e) { faulted(ctx, `comment on ${t.id}`)(e); } }
  db.kvJson(`${STOP_WHY}${t.id}`, { cause: 'nothing left', text: why });
  db.upsertTicket({ id: t.id, source: t.source, intent: 'cancelled' });
}

// The failed tests of a repository's red main as the record has them; null when main is not red.
export const redTests = (db, slug) => { const s = load(db, slug); return s.red ? s.tests ?? [] : null; };
// A run that waits for main to pass, and the event that ends that wait.
export const MAIN_PASSED = 'main.passed';
const waitKey = run => `mainwait:${run}`;
export const waitMain = (db, run, slug) => db.meta(waitKey(run), slug === null ? null : String(slug).toLowerCase());
export const waitsMain = (db, run) => db.meta(waitKey(run)) !== null;
function mainPassed({ db, hub, now = Date.now }) {
  for (const r of db.openRuns()) if (db.meta(waitKey(r.id)) === String(hub.slug).toLowerCase()) db.addEvent({ key: `engine:${MAIN_PASSED}:${r.id}:${now()}`, source: 'engine', type: MAIN_PASSED, ticket: r.ticket, payload: { repo: hub.slug } }, { handled: true });
}

// A fault of the answer or close path is logged, never swallowed; the read gives nothing and the caller goes on.
const faulted = (ctx, what) => e => { (ctx.log ?? (() => {}))(`main of ${ctx.hub?.slug}: could not ${what}: ${e?.message ?? e}`); return false; };

// ctx: { db, hub, tracker, repoKey, into: cfg.filing.alarms, prefix, now }
async function readMainOnce(ctx, ev) {
  const { db, hub } = ctx, p = ev?.payload ?? {};
  // A run of a pull request, or of a repository with no required check, is not a read of main.
  if (ev?.type !== 'check.finished' || p.prs?.length || String(p.repo).toLowerCase() !== String(hub.slug).toLowerCase() || !(await checksOf(hub)).length) return;
  // The newest finished result on the branch, whether or not newer commits are waiting. An event of any other commit changes nothing:
  // a run of an older commit than that result is no news, and a newer commit's own event reads it.
  // A finished run of the culprit workflow reads no main: it brings the answer for the failed commit the record holds.
  if (isCulpritRun(p)) {
    const s = load(db, hub.slug), named = culpritSha(p);
    if (named) { if (await answerNamed(ctx, s, named, p).catch(faulted(ctx, 'write the answer'))) save(db, hub.slug, s); return; }
    if (await clearIfNoRepeat(ctx, s).catch(faulted(ctx, 'clear on did not repeat')) || await writeAnswer(ctx, s).catch(faulted(ctx, 'write the answer'))) save(db, hub.slug, s);
    return;
  }
  const s = load(db, hub.slug), now = (ctx.now ?? Date.now)();
  hub.setCleared?.(s.cleared);
  const res = await hub.mainRun({ live: p.sha });
  if (!res || (p.sha && p.sha !== res.sha)) return;
  // A failed run of a cleared commit that is newer than the one cleared removes the mark: main is read as failed again.
  if (s.cleared && !PASSED.has(res.conclusion) && res.sha === s.cleared.sha) { s.cleared = null; hub.setCleared?.(null); }
  if (PASSED.has(res.conclusion)) {
    const reran = s.rerun?.sha === res.sha;
    if (reran) {
      for (const test of s.rerun.tests.length ? s.rerun.tests : ['(no test named)']) s.flaky.push({ test, at: now, url: s.rerun.url });
    }
    // A test file that passed on the second try of its job leaves main green, so it is counted here, once for each commit.
    if (s.unstableAt !== res.sha && hub.unstableTests) {
      const found = await hub.unstableTests(res.sha).catch(faulted(ctx, 'read the unstable tests'));
      if (found) { s.unstableAt = res.sha; for (const f of found) s.flaky.push({ ...f, at: now }); }
    }
    s.rerun = null;
    s.last = null;
    s.flaky = s.flaky.filter(f => now - f.at <= FLAKY.days * 86_400_000);
    const counts = {};
    for (const f of s.flaky) counts[f.test] = (counts[f.test] ?? 0) + 1;
    const often = Object.keys(counts).filter(t => counts[t] >= FLAKY.count);
    if (often.length) {
      const links = s.flaky.filter(f => often.includes(f.test)).map(f => `- ${f.test}: ${f.url}`);
      await fileRepair(ctx, s, { sha: res.sha, holds: false, url: res.url, tests: often, log: '', lead: `These tests failed on main and passed on a rerun ${FLAKY.count} times in ${FLAKY.days} days:\n${links.join('\n')}` });
      s.flaky = s.flaky.filter(f => !often.includes(f.test));
    }
    if (s.red) await clearRed(ctx, s, res);
    else await settleHeld(ctx, s, res).catch(faulted(ctx, 'close on a pass'));
    return save(db, hub.slug, s);
  }
  // Failed. The first failure runs its failed jobs again; the next failed result is the second: a rerun of it, or a newer commit's.
  // A rerun that ended cancelled is no result, so it is never read here. The same result read twice is read once.
  const rid = String(res.id ?? `${res.run ?? ''}#${p.attempt ?? 1}`), key = `${res.sha}:${rid}`;
  if (s.last === key) return;
  const second = !!s.rerun;
  const seen = res.run ? await hub.runFailures(res.run, res.id) : { tests: [], log: '' };
  if (!s.red) { s.red = true; s.since = now; }
  s.sha = s.repairSha = res.sha;
  s.failId = res.id ?? null;
  s.last = key;
  if (seen.tests.length) s.tests = seen.tests;
  if (!second && res.run) {
    await hub.rerunMain(res.run);
    s.rerun = { sha: res.sha, run: res.run, rid, url: res.url, tests: seen.tests };
    return save(db, hub.slug, s);
  }
  s.rerun = null;
  hold(s, res.sha);
  await fileRepair(ctx, s, { sha: res.sha, url: res.url, tests: seen.tests, log: seen.log, lead: 'The required check failed on main, and it failed again when its failed jobs ran again.' });
  save(db, hub.slug, s);
}

// The open repair ticket of the record, else one a person filed by hand with the role (of this repository): the record then names it.
function openRepair(db, s, repoKey) {
  if (s.ticket && !ended(db.ticket(s.ticket))) return s.ticket;
  const hand = db.tickets().find(t => isRepair(t) && !ended(t) && (!repoKey || !t.repo || t.repo === repoKey));
  if (hand) s.ticket = hand.id;
  return hand?.id ?? null;
}

// The tip of a repository's main the engine saw last; null when it never looked (or there is no database).
const tipKey = slug => `mainred:tip:${String(slug).toLowerCase()}`;
// Keeps the tip of a repository's main the engine's look saw. True when it moved since the last one.
export function noteMain(db, slug, tip) {
  const key = tipKey(slug), was = db.kv(key);
  if (!tip || was === String(tip)) return false;
  db.kv(key, String(tip));
  return was !== null;
}

// The last look at a repository's main, kept as "<when> <tip> done": done only when the result it read was that tip's own, so a tip whose
// checks still ran is not taken as seen. next: when the same tip is read again.
const lookKey = slug => `mainred:look:${String(slug).toLowerCase()}`;
function lastLook(db, slug) {
  const tip = db.kv(`mainred:tip:${String(slug).toLowerCase()}`) ?? '', [at, seen = '', done] = String(db.kv(lookKey(slug)) ?? 0).split(' ');
  return { tip, moved: !!tip && tip !== seen, next: Number(at) + (tip && tip === seen && done && !load(db, slug).red ? SAME_TIP_MS : LOOK_GAP_MS) };
}
export const nextMainLook = (db, slug) => lastLook(db, slug).next;

// One look at the newest run of the required check on main, for a red main no event told the engine about. Throttled: while the tip is
// the one of the last look and its own checks had finished, a look within SAME_TIP_MS of it is no look; with no tip known, an unfinished
// tip, or while main is red (no event may say it passed), within LOOK_GAP_MS (ctx.first, at start: SAME_TIP_MS, and always while red). Red with no open repair
// ticket: the repair is filed at once.
async function lookMainOnce(ctx) {
  const { db, hub } = ctx, now = (ctx.now ?? Date.now)(), key = lookKey(hub.slug);
  if (!(await checksOf(hub)).length) return null;
  const { tip, moved, next } = lastLook(db, hub.slug), s = load(db, hub.slug);
  // At start: an engine that starts often (after each update) does not read every quiet main again. One that is red, or that was not
  // looked at in the last SAME_TIP_MS, is.
  const was = db.kv(key), recent = was !== null && !s.red && !moved && now - Number(String(was).split(' ')[0]) < SAME_TIP_MS;
  if (ctx.first ? recent : !moved && now < next) return null;
  db.kv(key, `${now} ${tip}`);
  hub.setCleared?.(s.cleared);
  let res;
  try { res = await hub.mainRun(); }
  catch (e) { if (ctx.first) { if (was === null) db.kvDelete(key); else db.kv(key, was); } throw e; } // a look at start that read nothing is no look: the next start looks
  if (!res) return null;
  if (res.tip) { noteMain(db, hub.slug, res.tip); db.kv(key, `${now} ${res.tip}${res.sha === res.tip ? ' done' : ''}`); }
  if (PASSED.has(res.conclusion)) {
    // The newest result passed and the mark is still red: the event that ends it was missed, so the look ends it as the event does.
    if (s.red) { await clearRed(ctx, s, res); save(db, hub.slug, s); }
    else { await settleHeld(ctx, s, res).catch(faulted(ctx, 'close on a pass')); save(db, hub.slug, s); }
    return null;
  }
  if (s.cleared && res.sha === s.cleared.sha) { s.cleared = null; hub.setCleared?.(null); }
  if (!s.red) { s.red = true; s.since = now; }
  s.sha = s.repairSha = res.sha;
  s.failId = res.id ?? null;
  hold(s, res.sha);
  if (!openRepair(db, s, ctx.repoKey)) {
    const seen = res.run ? await hub.runFailures(res.run, res.id) : { tests: [], log: '' };
    s.tests = seen.tests;
    await fileRepair(ctx, s, { sha: res.sha, url: res.url, tests: seen.tests, log: seen.log, lead: 'The required check was already failing on main when the engine first looked.' });
  } else if (!(await clearIfNoRepeat(ctx, s).catch(faulted(ctx, 'clear on did not repeat')))) await writeAnswer(ctx, s).catch(faulted(ctx, 'write the answer')); // a look also brings an answer no event told about
  save(db, hub.slug, s);
  return s.ticket;
}

// ---- culprit answers stored before the late-answer fix (OSS-9133) ----
// The record's repair ticket and the failed commits it holds: what a replay of the stored answers must be run again for when it changes.
const shape = (db, slug) => { const s = load(db, slug); return `${s.ticket ?? ''}:${(s.held ?? []).length}`; };
// A read of one finished run or one look, then the stored answers again when the repair ticket was opened or a commit was added to it.
export async function readMain(ctx, ev) {
  const before = shape(ctx.db, ctx.hub?.slug);
  try { return await readMainOnce(ctx, ev); } finally { if (shape(ctx.db, ctx.hub?.slug) !== before) await replayCulprits(ctx).catch(faulted(ctx, 'replay the stored answers')); }
}
export async function lookMain(ctx) {
  const before = shape(ctx.db, ctx.hub?.slug);
  try { return await lookMainOnce(ctx); } finally { if (shape(ctx.db, ctx.hub?.slug) !== before) await replayCulprits(ctx).catch(faulted(ctx, 'replay the stored answers')); }
}
// Reads the stored culprit runs of this repository, those marked handled too, and applies the answer of each to the open repair ticket that
// holds its failed commit, through the path of a live run (answerNamed). An answer already written is written no more (its key). Run at
// start, and whenever the ticket opens or a commit is added to it. True when the record changed.
export async function replayCulprits(ctx) {
  const { db, hub } = ctx;
  if (!hub?.culpritAnswer || !db.eventsOfType) return false;
  const s = load(db, hub.slug), t = s.ticket && db.ticket(s.ticket);
  if (!t || ended(t)) return false;
  const seen = new Set(), stored = db.eventsOfType('check.finished', '%culprit%').filter(e => String(e.payload?.repo).toLowerCase() === String(hub.slug).toLowerCase() && !e.payload?.prs?.length && isCulpritRun(e.payload));
  let changed = false;
  for (const e of stored.reverse()) { // the newest run of each failed commit first
    const sha = culpritSha(e.payload), h = sha && heldOf(s).find(x => same(x.sha, sha));
    if (!h || seen.has(h.sha) || h.done || h.key) continue;
    seen.add(h.sha);
    if (await answerNamed(ctx, s, sha, e.payload).catch(faulted(ctx, 'write the answer'))) changed = true;
    if (ended(db.ticket(s.ticket))) break;
  }
  if (changed) save(db, hub.slug, s);
  return changed;
}

// The mark ends when a newer commit passes or when a rerun of the commit it stands on passes; the caller saves the record.
async function clearRed(ctx, s, res) {
  const { db, hub } = ctx;
  const rerunOfHeld = res.sha === s.sha;
  if (rerunOfHeld) markDone(s, s.sha, 'rerun passed');
  s.red = false;
  s.since = null;
  s.sha = null;
  s.rerun = null;
  s.last = null;
  if (rerunOfHeld && pending(s).length) { /* another failed commit of this ticket has no answer yet: it stays open */ }
  else if (rerunOfHeld) await closeRepair(ctx, s, res, 'The failure did not repeat on a rerun: main passes, so this ticket closes itself.', { builtStays: false });
  else await closeRepair(ctx, s, res, 'Main passes again before the build started: this ticket closes itself.', { builtStays: true });
  s.tests = [];
  save(db, hub.slug, s); // a run the event wakes reads that main passes
  mainPassed(ctx);
}

// The repair as today, then the culprit answer when one is there. A read that fails adds nothing and never stops the filing.
async function fileRepair(ctx, s, info) {
  await fileRepairText(ctx, s, info);
  if (info.sha === s.sha) await writeAnswer(ctx, s).catch(faulted(ctx, 'write the answer'));
}

// The owner's answers of the last days that bear on the failure, newest first: those on the tickets of the merges, and those that name
// another repository of this owner that the log names (live, 2026-12-27: a repair asked again for what he had answered on another ticket).
export function ruledOn(db, { slug, log = '', tickets = [], now = Date.now() }) {
  const [owner, own] = String(slug).toLowerCase().split('/'), plain = reEscape;
  const names = new Set([...String(log).toLowerCase().matchAll(new RegExp(`(?<![\\w.-])${plain(owner)}/([\\w-]+(?:\\.[\\w-]+)*)`, 'g'))].map(m => m[1]).filter(n => n !== own));
  if (!names.size && !tickets.length) return [];
  const named = [...names].map(n => new RegExp(`(?<![\\w-])${plain(n)}(?![\\w-])`, 'i'));
  return db.raw.prepare(`SELECT a.ticket, a.round, a.body, q.body asked FROM entries a JOIN entries q ON q.ticket=a.ticket AND q.kind='question' AND q.round=a.round
    WHERE a.kind='answer' AND a.at>=? ORDER BY a.at DESC, a.rowid DESC`).all(now - RULED.days * 86_400_000).map(r => {
    const a = JSON.parse(r.body), said = [a.choice, a.text !== a.choice && a.text].filter(Boolean).join(': ').replace(/\s+/g, ' ').slice(0, 300);
    return { ticket: r.ticket, round: r.round, asked: String(JSON.parse(r.asked).text ?? '').replace(/\s+/g, ' ').slice(0, 300), said };
  }).filter(r => r.said && (tickets.includes(r.ticket) || named.some(re => re.test(`${r.asked} ${r.said}`)))).slice(0, RULED.count);
}

async function fileRepairText(ctx, s, info) {
  const { db, hub, tracker, into } = ctx, slug = hub.slug;
  const pass = await hub.lastPassed?.(info.sha).catch(() => null);
  const merges = pass ? await hub.mergesSince(pass, info.sha).catch(() => []) : [];
  const prefix = ctx.prefix ?? 'of/';
  const mergeTickets = [];
  const lines = merges.map(m => { const t = ticketOfPull(db, prefix)(m.branch, m.title, { repo: slug, number: m.number }); if (t) mergeTickets.push(t); return `- ${m.number ? `pull request ${m.number}` : m.sha.slice(0, 8)}: ${m.title}${t ? ` (ticket ${t})` : ''}`; });
  const ruled = ruledOn(db, { slug, log: info.log, tickets: mergeTickets, now: (ctx.now ?? Date.now)() });
  const text = [info.lead, `Run: ${info.url}`, `Commit that failed: ${info.sha}`,
    `Failed tests: ${info.tests.length ? info.tests.join(', ') : 'none named in the log'}`,
    info.log ? `The last lines of the log:\n${String(info.log).slice(-LOG_CHARS)}` : '',
    `Last commit that passed: ${pass ?? 'not found in the last 20 commits'}`,
    `Merges since then:\n${lines.length ? lines.join('\n') : '- none found'}`,
    ruled.length ? `The owner already answered:\n${ruled.map(r => `- ${r.ticket} round ${r.round}: "${r.asked}" He answered: "${r.said}"`).join('\n')}\nRead what those tickets did, and carry on from these answers. Never ask what one of them settles. A yes to one action (a push, a delete, a rewrite) was for that ticket alone: it does not let you do it again.` : ''].filter(Boolean).join('\n\n');
  const open = openRepair(db, s, ctx.repoKey);
  if (open) { await tracker?.comment?.(open, `Main failed again.\n\n${text}`, `mainred:${open}:${info.sha}`); return; }
  if (!tracker?.create) return;
  const head = into?.under && db.ticket(into.under), under = head && !ended(head) ? into.under : null;
  const title = `Repair the red main of ${ctx.repoKey ?? slug}`;
  const body = [text, 'Find the cause. Fix it, or revert the merge that caused it and open that merge\'s ticket again with the reason. Never turn a test off.',
    'The engine files no other repair ticket for this repository while this one is open: a new failure is added to it.'].join('\n\n');
  const roles = [ENGINE_ROLE, REPAIR_ROLE];
  const { refused: _r, unmapped: _u, stage: _s, ...made } = await tracker.create({ title, body, parent: under, ...(ctx.repoKey ? { repo: ctx.repoKey } : {}), job: tracker.defaultJob ?? 'build', roles, priority: 1, key: `mainred:${slug}:${info.sha}` });
  db.tx(() => {
    if (!db.ticket(made.id)) db.upsertTicket({ title, body, parent: under, blockers: [], job: tracker.defaultJob ?? 'build', ...made, line: engineLine(db, under), roles, priority: 1, source: tracker.name ?? made.source ?? 'local' }, { by: 'engine' });
    s.ticket = made.id;
    s.held = info.sha && info.holds !== false ? [{ sha: info.sha }] : [];
    db.upsertTicket({ id: made.id, source: db.ticket(made.id).source, priority: 1 }); // the tracker's own Urgent comes back with its next read
  });
}

// ---- the culprit answer ----
// The failed commits a repair ticket holds (s.held: { sha, key?, done? }): its first one and each one added as "Main failed again".
// `done` is "did not repeat" or "rerun passed"; `key` is the answer last written for it. The ticket closes on did-not-repeat only when none is pending.
const same = (a, b) => !!a && !!b && (a === b || (Math.min(a.length, b.length) >= 7 && (a.startsWith(b) || b.startsWith(a))));
const heldOf = s => { if (!s.held) s.held = [s.repairSha ?? s.sha].filter(Boolean).map(sha => ({ sha })); return s.held; };
function hold(s, sha) { if (sha && !heldOf(s).some(h => h.sha === sha)) s.held.push({ sha }); }
const markDone = (s, sha, how) => { const h = heldOf(s).find(x => same(x.sha, sha)); if (h) h.done = h.done ?? how; else s.held.push({ sha, done: how }); };
const pending = s => heldOf(s).filter(h => !h.done);
// Main passed on a newer commit: a held commit whose culprit run gave no answer (none, unreadable or skipped) is settled, and the ticket closes
// naming each such commit. A held commit with a real answer, or whose read faults, stays pending. The caller saves the record.
async function settleHeld(ctx, s, res) {
  const { db, hub } = ctx, t = s.ticket && db.ticket(s.ticket);
  if (!t || ended(t) || s.red || !hub.culpritAnswer || !pending(s).length || heldOf(s).some(h => same(h.sha, res.sha))) return;
  const none = [];
  for (const h of pending(s)) {
    let a;
    try { a = await hub.culpritAnswer(h.sha); } catch (e) { faulted(ctx, 'read the culprit answer')(e); return; }
    if (a && !a.none) return;
    none.push(h);
  }
  for (const h of none) h.done = 'no answer';
  await closeRepair(ctx, s, res, `Main passes again, so this ticket closes itself. The culprit run gave no answer for failed commit ${none.map(h => h.sha.slice(0, 8)).join(', ')}.`, { builtStays: false });
}
// The failed commit a culprit run names: the live run-name is `culprit of <sha>`; its own head is the tip of main, never the failed commit.
const culpritSha = p => /^culprit of ([0-9a-f]{7,40})\s*$/i.exec(String(p?.name ?? ''))?.[1]?.toLowerCase() ?? null;

// A culprit answer for a commit the run names. It is written on the open repair ticket that holds that commit (the first failed commit or one
// added later); an answer that matches no repair ticket is logged with its failed commit and run, never dropped. True when the record changed.
async function answerNamed(ctx, s, sha, p) {
  const { db, hub, tracker } = ctx, log = ctx.log ?? (() => {});
  const t = s.ticket && db.ticket(s.ticket);
  const h = t && !ended(t) ? heldOf(s).find(x => same(x.sha, sha)) : null;
  if (!h) { log(`main of ${hub.slug}: culprit answer for failed commit ${sha} (run ${p.run ?? '?'}) matches no open repair ticket`); return false; }
  if (same(h.sha, s.sha ?? s.repairSha)) {
    // The commit the mark stands on: a did-not-repeat answer clears it; the ticket then stays open only for a held commit with no answer yet, and the answer is written on it as for any held commit.
    if (!(await clearIfNoRepeat(ctx, s))) return writeAnswer(ctx, s);
    if (ended(db.ticket(t.id))) return true;
  }
  const a = await hub.culpritAnswer(h.sha);
  if (!a) { log(`main of ${hub.slug}: culprit run ${p.run ?? '?'} for failed commit ${sha} gave no readable answer`); return false; }
  const { key, text } = answerText(a, ctx.prefix ?? 'of/', db, hub.slug);
  if (h.key === key) return false;
  await tracker?.comment?.(t.id, `Culprit answer for failed commit ${h.sha}: ${text}`, `mainred:answer:${t.id}:${h.sha}:${key}`);
  h.key = key;
  if (a.culprit === 'did not repeat') {
    h.done = h.done ?? 'did not repeat';
    if (!pending(s).length) await closeRepair(ctx, s, { sha: h.sha }, `The failure did not repeat: every failed commit of this ticket passed when run again. Culprit run: ${a.url}`, { builtStays: false });
  }
  return true;
}
// The answer "did not repeat" for the commit the mark stands on ends it as a pass does: the commit is recorded as cleared (the hub then
// reads its failed runs up to the one seen as passed), its failing tests count as flaky, and the repair ticket closes with the link to the culprit run (a started build keeps it only with an open pull
// request). An answer for another commit, or one read twice, changes nothing. A release still needs a passed gate. True when it cleared.
async function clearIfNoRepeat(ctx, s) {
  const { db, hub } = ctx;
  if (!s.red && !s.sha && s.repairSha) return clearLate(ctx, s);
  if (!s.red || !s.sha || s.cleared?.sha === s.sha || !hub.culpritAnswer) return false;
  const a = await hub.culpritAnswer(s.sha);
  if (!a || a.none || a.failed !== s.sha || a.culprit !== 'did not repeat') return false;
  const now = (ctx.now ?? Date.now)();
  s.cleared = { sha: s.sha, id: s.failId ?? null, url: a.url };
  hub.setCleared?.(s.cleared);
  const url = s.rerun?.url ?? a.url;
  for (const test of (s.tests ?? []).length ? s.tests : ['(no test named)']) s.flaky.push({ test, at: now, url: a.url ?? url });
  s.flaky = s.flaky.filter(f => now - f.at <= FLAKY.days * 86_400_000);
  const counts = {};
  for (const f of s.flaky) counts[f.test] = (counts[f.test] ?? 0) + 1;
  const often = Object.keys(counts).filter(t => counts[t] >= FLAKY.count);
  const sha = s.sha;
  s.red = false; s.since = null; s.sha = null; s.rerun = null; s.last = null; s.tests = [];
  if (often.length) {
    const links = s.flaky.filter(f => often.includes(f.test)).map(f => `- ${f.test}: ${f.url}`);
    await fileRepair(ctx, s, { sha, url: a.url, tests: often, log: '', lead: `These tests failed on main and passed on a rerun ${FLAKY.count} times in ${FLAKY.days} days:\n${links.join('\n')}` }).catch(faulted(ctx, 'file the flaky repair'));
    s.flaky = s.flaky.filter(f => !often.includes(f.test));
  }
  markDone(s, sha, 'did not repeat');
  if (!pending(s).length) await closeRepair(ctx, s, { sha }, `The failure did not repeat: the failed check passed when run again on the failed commit. Culprit run: ${a.url}`, { builtStays: false });
  save(db, hub.slug, s);
  mainPassed(ctx);
  return true;
}

// Main passed again and cleared the red mark, but the repair ticket is open and keeps the failed commit (s.repairSha): a late answer
// "did not repeat" for it closes the ticket as the answer does before the pass.
async function clearLate(ctx, s) {
  const { db, hub } = ctx, t = s.ticket && db.ticket(s.ticket);
  if (!t || ended(t)) { s.repairSha = null; return false; }
  if (!hub.culpritAnswer) return false;
  const a = await hub.culpritAnswer(s.repairSha);
  if (!a || a.none || a.failed !== s.repairSha || a.culprit !== 'did not repeat') return false;
  markDone(s, s.repairSha, 'did not repeat');
  if (!pending(s).length) await closeRepair(ctx, s, { sha: s.repairSha }, `The failure did not repeat: the failed check passed when run again on the failed commit. Culprit run: ${a.url}`, { builtStays: false });
  if (ended(db.ticket(t.id))) s.repairSha = null;
  save(db, hub.slug, s);
  return true;
}

const ANSWER_LEAD = /^(Broken by:|The failure did not repeat:|The failure is repaired:|The culprit run gave no answer:)/;

// The first paragraph an answer gives, and the key that tells one answer from another (the same key is written once).
export function answerText(a, prefix = 'of/', db = null, repo = null) {
  if (a.none) return { key: `none:${a.url}`, text: `The culprit run gave no answer: ${a.url}.` };
  if (a.culprit === 'did not repeat') return { key: `repeat:${a.url}`, text: `The failure did not repeat: ${a.url}.` };
  if (a.culprit === 'repaired') return { key: `repaired:${a.url}`, text: `The failure is repaired: a newer commit of main passed the gate. ${a.url}.` };
  const pull = a.pr?.number ?? a.pull, ticket = a.pr ? (db ? ticketOfPull(db, prefix) : ticketOf(prefix))(a.pr.branch, a.pr.title, { repo, number: a.pr.number }) : null;
  const who = [pull ? `pull request ${pull}` : null, `commit ${a.culprit}`, ticket ? `ticket ${ticket}` : null].filter(Boolean).join(', ');
  return { key: `by:${a.culprit}:${pull ?? ''}`, text: `Broken by: ${who}. Fix or revert that merge first.` };
}

// The ticket's text with `lead` as its first paragraph: an earlier answer's paragraph is replaced, anything else is kept below it.
export const withLead = (body, lead) => {
  const parts = String(body ?? '').split(/\n\n/);
  if (ANSWER_LEAD.test(parts[0])) parts.shift();
  return [lead, ...parts].filter(Boolean).join('\n\n');
};

// Reads the answer for the commit the red record holds and writes it on the open repair ticket, in the tracker and on the board. True when
// it wrote. The record (`s.answer`, { sha, key }) is saved by the caller; an answer already written, or one with nothing new, writes nothing.
export async function writeAnswer(ctx, s) {
  const { db, hub, tracker } = ctx;
  const sha = s.sha ?? s.repairSha;
  if (!hub.culpritAnswer || !sha || !s.ticket) return false;
  const t = db.ticket(s.ticket);
  if (!t || ended(t)) return false;
  const a = await hub.culpritAnswer(sha);
  if (!a) return false;
  const { key, text } = answerText(a, ctx.prefix ?? 'of/', ctx.db, ctx.hub?.slug);
  if (s.answer?.sha === sha && s.answer.key === key) return false;
  const body = withLead(t.body, text);
  if (tracker?.updateBody) await tracker.updateBody(t.id, body);
  if (db.ticket(t.id)?.body !== body) db.upsertTicket({ id: t.id, source: t.source, body });
  s.answer = { sha, key };
  return true;
}

// Whether the poll should list the culprit runs of a repository: its main is red, or its open repair ticket has no answer yet.
export function wantsCulprit(db, slug) {
  const s = load(db, slug);
  if (s.red) return true;
  const t = s.ticket && db.ticket(s.ticket);
  return !!t && !ended(t) && (!s.answer || (s.held ?? []).some(h => !h.key && !h.done));
}
