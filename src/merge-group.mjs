// Green pull requests of one repository merge as a group after one check of all of them together (src/merge-turn.mjs hands out the
// turns; this is what the turn holder does when two or more armed pull requests only wait for it). The engine makes one branch with
// main and each of them as its own squash commit (urgent first, then the longest armed, at most GROUP_MAX), opens one pull request
// on it for the checks, and reads that one check. Green, in a repository that asks for branches up to date with main: main moves to exactly
// that checked commit, so main holds the files that were checked together with main, and each pull request is merged as its own commit
// with its own author and title. In any other repository main may move while the check runs: the group is checked again only when main
// changed one of its files, as for a single pull request, and then each of its pull requests is merged on the host, one after the other. Red: the group is
// split in two and each half is checked, until the one that fails is alone; it goes back to its build with the log, the rest merge.
// A pull request that conflicts with the group is left out and goes on in the usual way (a turn, then an update of its branch).
import { mergeTurn, waiting, laterAt, raceKey } from './merge-turn.mjs';
import { sleep } from './time.mjs';

export const GROUP_MAX = 8;
export const GROUP_HOLD_MS = 15000; // a holder that waits for others to reach their merge looks again after this long
export const GROUP_LOOK_MS = 30000; // a group whose check runs is looked at again after this long
const LAND_TRIES = 3; // tries of one merge in a group that lands: the host works out anew whether it merges after each merge before it
const driving = new Set(); // groups a look is working on now: one look drives a group at a time

const read = (db, key) => JSON.parse(db.meta(key) ?? 'null');
const write = (db, key, v) => db.meta(key, v == null ? null : JSON.stringify(v));

// A pull request that is open, free of conflicts and has passed every check of its own: it only waits for a turn.
async function green(hub, w) {
  try {
    const p = await hub.pr(w.pr);
    return p?.state === 'open' && !p.conflicting && !p.checks.pending.length && !p.checks.failing.length && !p.checks.cancelled.length;
  } catch { return false; }
}

// What this run's merge wait learns from its group: { landed: commit } when its pull request merged in a group, { bad } when its check
// failed alone, { on: 'group', check, size } while a group that holds it is checked, or null when it is in no group.
// `behind`: the repository asks for branches up to date, and this one is not. `clash`: it does not ask, and main changed a file of this one.
// `mayStart` says whether a new group may be checked now (not on a red main).
export async function groupTurn(db, hub, run, ticket, { behind, clash = false, mayStart = async () => true, pause = sleep }) {
  if (!hub.groupOpen) return null;
  const landed = db.meta(`landed:${run}`);
  if (landed) return { landed };
  const bad = read(db, `bad:${run}`);
  if (bad) { write(db, `bad:${run}`, null); return { bad }; }
  const key = `group:${ticket.repo ?? ''}`;
  let st = read(db, key);
  if (!st?.queue?.length) st = null;
  if (st && !st.runs.includes(run)) return null; // left out: it goes on in the usual way
  if (!st) {
    if (!behind && !clash) return null;
    if (!mergeTurn(db, run, ticket).mine || !await mayStart()) return null;
    const self = { run, ticket: ticket.id, pr: db.pr(run), since: Number(db.meta(`armed:${run}`)) || db.now() };
    const all = waiting(db, ticket);
    if (!all.some(w => w.run === run)) all.push({ ...self, urgent: false });
    all.sort((a, b) => (b.urgent - a.urgent) || (a.since - b.since) || String(a.run).localeCompare(String(b.run)));
    const list = [];
    for (const w of all) { if (list.length >= GROUP_MAX) break; if ((behind || !w.repair) && !db.meta(`nogroup:${w.run}`) && await green(hub, w)) list.push(w); } // a repair of a red main merges by itself: the others wait for a green main
    if (list.length < 2) {
      // Another run of the repository may reach its merge in a moment: the holder looks once more before it goes on alone.
      const others = db.tickets().some(x => x.id !== ticket.id && x.repo === ticket.repo && (x.intent ?? 'open') === 'open' && db.runsOf(x.id).some(r => ['running', 'waiting'].includes(r.state) && !list.some(w => w.run === r.id)));
      if (others && !db.meta(`groupwait:${run}`)) { db.meta(`groupwait:${run}`, db.now()); return { hold: true }; }
      return null;
    }
    st = { strict: !!behind, splits: 0, runs: list.map(w => w.run), queue: [{ runs: list.map(w => w.run), prs: list.map(w => w.pr) }], began: db.now() };
    write(db, key, st);
  }
  if (driving.has(key)) return said(st, run);
  driving.add(key);
  try { await drive(db, hub, key, st, ticket, pause); }
  finally { driving.delete(key); }
  const after = read(db, key);
  if (db.meta(`landed:${run}`)) return { landed: db.meta(`landed:${run}`) };
  const gone = read(db, `bad:${run}`);
  if (gone) { write(db, `bad:${run}`, null); return { bad: gone }; }
  return after?.runs?.includes(run) ? said(after, run) : null;
}

// The engine's look wakes only the holder of the turn: the other runs of a group are marked to look again at each step of it
// (the mark that wakeMerge in the controller sets).
const wake = (db, runs) => { for (const r of runs) if (db.kv(`mlook:wake:${r}`) === null) db.kv(`mlook:wake:${r}`, '1'); };
const said = (st, run) => ({ on: 'group', check: st.queue[0]?.group?.pr ?? null, size: st.queue.find(s => s.runs.includes(run))?.runs.length ?? st.runs.length });

// One step of the group: build and open its check, read it, then land it, split it or hand the failing pull request back.
async function drive(db, hub, key, st, ticket, pause) {
  const sub = st.queue[0];
  const save = () => write(db, key, st.queue.length ? st : null);
  // A group kept by a version before this one has no `strict`: it was made only where branches must be up to date.
  const strict = st.strict !== false, tip = await hub.baseHead();
  let stale = !sub.group || (tip !== sub.group.base && (strict || tip !== sub.group.seen));
  if (stale && sub.group && !strict) {
    // Main moved: a group whose files main did not change stays checked. A comparison that cannot be made throws, and the next look tries again.
    if (!await hub.mainClash(sub.group.pr)) { sub.group.seen = tip; stale = false; save(); }
    else if ((sub.moved = (sub.moved ?? 0) + 1) > 1 && sub.runs.length > 1) { // again: a smaller group shares fewer files with main
      await hub.groupClose?.(sub.group);
      halve(db, st);
      return save();
    }
  }
  if (stale) {
    if (sub.group) await hub.groupClose?.(sub.group);
    let g;
    try { g = await hub.groupOpen(sub.prs); }
    catch (e) {
      // The push screen refused the group branch (it holds the pull requests' text): no retry clears it. The group is dropped and each pull request goes on alone.
      if (!['push-screen-refused', 'push-key-refused'].includes(e?.faultCause)) throw e;
      st.runs = st.runs.filter(r => !sub.runs.includes(r));
      st.queue.shift();
      for (const r of sub.runs) db.meta(`nogroup:${r}`, 1); // no new group holds it either
      wake(db, sub.runs);
      return save();
    }
    const out = sub.runs.filter((r, i) => g.left.includes(sub.prs[i]));
    st.runs = st.runs.filter(r => !out.includes(r));
    sub.prs = sub.prs.filter((n, i) => !out.includes(sub.runs[i]));
    sub.runs = sub.runs.filter(r => !out.includes(r));
    if (!g.included.length) { st.queue.shift(); await hub.groupClose?.(g); return save(); }
    sub.group = g;
    wake(db, sub.runs);
    return save();
  }
  const c = await hub.groupState(sub.group.pr);
  if (c.state === 'pending' || (c.state === 'none' && !c.failing.length)) return;
  if (c.cancelled.length && !c.failing.length) { // a cancelled check is no failed one: it runs again, once for each group
    if (!sub.rerun) { sub.rerun = true; for (const url of c.cancelled) await hub.rerun?.(url); save(); }
    return;
  }
  if (c.failing.length) {
    await hub.groupClose?.(sub.group);
    if (sub.runs.length === 1) { // the pull request that fails
      let log = '';
      try { log = String((await hub.failedLog?.(sub.group.pr)) ?? ''); } catch { log = ''; }
      write(db, `bad:${sub.runs[0]}`, { check: sub.group.pr, pr: sub.prs[0], failing: c.failing, log });
      wake(db, sub.runs);
      st.runs = st.runs.filter(r => r !== sub.runs[0]);
      st.queue.shift();
      return save();
    }
    st.splits = (st.splits ?? 0) + 1;
    halve(db, st);
    return save();
  }
  if (!strict) return landEach(db, hub, st, sub, ticket, save, pause);
  let commit;
  try { commit = await hub.groupLand(sub.group); }
  catch (e) {
    if (e?.kind === 'transient' || e?.rateLimited || (sub.tries = (sub.tries ?? 0) + 1) > 3) throw e;
    await hub.groupClose?.(sub.group); // main moved or refused the move: the group is built and checked again
    sub.group = null;
    return save();
  }
  for (const [i, r] of sub.runs.entries()) landed(db, r, sub.prs[i], commit, sub.group.pr, ticket);
  finish(db, st, sub, sub.runs, ticket);
  save();
}

// The first group of the line becomes two halves, each with its own check.
function halve(db, st) {
  const sub = st.queue[0], h = Math.ceil(sub.runs.length / 2);
  wake(db, sub.runs);
  st.queue.splice(0, 1, { runs: sub.runs.slice(0, h), prs: sub.prs.slice(0, h) }, { runs: sub.runs.slice(h), prs: sub.prs.slice(h) });
}

function landed(db, run, pr, commit, group, ticket) {
  db.meta(`landed:${run}`, commit);
  db.addEvent({ key: `engine:grouped:${run}:${pr}`, source: 'engine', type: 'pr.merged', ticket: db.run(run)?.ticket ?? ticket.id, payload: { number: pr, group } }, { handled: true });
}

// A green group where branches need not be up to date: each pull request is merged on the host with every check a single merge has
// (hub.merge: its own checks, its head as the group read it, no red main). One that is refused leaves the group and goes on in the usual way.
async function landEach(db, hub, st, sub, ticket, save, pause) {
  const done = [];
  for (const [i, n] of sub.prs.entries()) {
    for (let left = LAND_TRIES; left > 0; left--) {
      try { await hub.merge(n, { at: sub.group.heads?.[n] }); landed(db, sub.runs[i], n, sub.group.head, sub.group.pr, ticket); done.push(sub.runs[i]); break; }
      catch (e) {
        if (/base branch was modified/i.test(e?.message) && e.head) laterAt(db, raceKey(sub.runs[i], e.head)); // it goes on the usual way, which asks later
        const passes = e?.kind === 'transient' || e?.rateLimited;
        // Nothing is merged yet and the reason passes by itself (a red main, a spent limit): the whole group waits, and is checked again if main changes its files.
        if (!done.length && passes && (sub.tries = (sub.tries ?? 0) + 1) <= 20) { save(); if (e.rateLimited || e.retryAt) throw e; return; }
        if (e?.rateLimited || e?.retryAt || e?.kind === 'refused' || left === 1) break;
        await pause(3000);
      }
    }
  }
  await hub.groupClose?.(sub.group);
  wake(db, sub.runs);
  if (done.length) finish(db, st, sub, done, ticket);
  else { st.runs = st.runs.filter(r => !sub.runs.includes(r)); st.queue.shift(); }
  save();
}

// Ends a group that landed.
function finish(db, st, sub, runs, ticket) {
  // The trial of group merging: size, whether the group check passed (as it stood, before any split), the splits it needed and the time from
  // the first wait to the last merge, kept under the key trial:group:<check> (a single merge under trial:single:<run>:<pr>).
  const first = Math.min(...runs.map(r => Number(db.meta(`armed:${r}`)) || st.began));
  db.kv(`trial:group:${sub.group.pr}`, JSON.stringify({ ticket: ticket.id, trial: 'group', size: runs.length, passed: !st.splits, splits: st.splits ?? 0, ms: db.now() - first }));
  st.runs = st.runs.filter(r => !sub.runs.includes(r));
  st.queue.shift();
}
