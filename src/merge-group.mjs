// In a repository that asks for branches up to date with main, green pull requests merge as a group after one check of all of them
// together. Any other repository merges each one as soon as its own checks pass. (src/merge-turn.mjs hands out the turns; this is what the turn holder does when two or more armed pull requests only wait for it). The engine makes one branch with
// main and each of them as its own squash commit (urgent first, then the longest armed, at most GROUP_MAX), opens one pull request
// on it for the checks, and reads that one check. Green: main moves to exactly that checked commit, so main holds the files that were
// checked together with main, and each pull request is merged as its own commit with its own author and title. Red: the group is
// split in two and each half is checked, until the one that fails is alone; it goes back to its build with the log, the rest merge.
// A pull request that conflicts with the group is left out and goes on in the usual way (a turn, then an update of its branch).
import { mergeTurn, waiting } from './merge-turn.mjs';

export const GROUP_MAX = 8;
export const GROUP_HOLD_MS = 15000; // a holder that waits for others to reach their merge looks again after this long
export const GROUP_LOOK_MS = 30000; // a group whose check runs is looked at again after this long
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
// `behind`: the repository asks for branches up to date, and this one is not.
export async function groupTurn(db, hub, run, ticket, { behind }) {
  if (!hub.groupOpen) return null;
  const landed = db.meta(`landed:${run}`);
  if (landed) return { landed };
  const bad = read(db, `bad:${run}`);
  if (bad) { write(db, `bad:${run}`, null); return { bad }; }
  const key = `group:${ticket.repo ?? ''}`;
  let st = read(db, key);
  if (!st?.queue?.length) st = null;
  // A group an engine before this one made in a repository that does not ask for branches up to date: each of its pull requests passed
  // its own checks, so the group ends and each merges by itself.
  if (st?.strict === false) {
    const { queue, runs } = st;
    st = null;
    write(db, key, null); // before the closes, so that another of its runs that looks meanwhile finds no group
    wake(db, runs);
    for (const s of queue) if (s.group) await hub.groupClose?.(s.group);
  }
  if (st && !st.runs.includes(run)) return null; // left out: it goes on in the usual way
  if (!st) {
    if (!behind) return null;
    if (!mergeTurn(db, run, ticket).mine) return null;
    const self = { run, ticket: ticket.id, pr: db.pr(run), since: Number(db.meta(`armed:${run}`)) || db.now() };
    const all = waiting(db, ticket);
    if (!all.some(w => w.run === run)) all.push({ ...self, urgent: false });
    all.sort((a, b) => (b.urgent - a.urgent) || (a.since - b.since) || String(a.run).localeCompare(String(b.run)));
    const list = [];
    for (const w of all) { if (list.length >= GROUP_MAX) break; if (!db.meta(`nogroup:${w.run}`) && await green(hub, w)) list.push(w); }
    if (list.length < 2) {
      // Another run of the repository may reach its merge in a moment: the holder looks once more before it goes on alone.
      const others = db.tickets().some(x => x.id !== ticket.id && x.repo === ticket.repo && (x.intent ?? 'open') === 'open' && db.runsOf(x.id).some(r => ['running', 'waiting'].includes(r.state) && !list.some(w => w.run === r.id)));
      if (others && !db.meta(`groupwait:${run}`)) { db.meta(`groupwait:${run}`, db.now()); return { hold: true }; }
      return null;
    }
    st = { splits: 0, runs: list.map(w => w.run), queue: [{ runs: list.map(w => w.run), prs: list.map(w => w.pr) }], began: db.now() };
    write(db, key, st);
  }
  if (driving.has(key)) return said(st, run);
  driving.add(key);
  try { await drive(db, hub, key, st, ticket); }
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
async function drive(db, hub, key, st, ticket) {
  const sub = st.queue[0];
  const save = () => write(db, key, st.queue.length ? st : null);
  const tip = await hub.baseHead();
  const stale = !sub.group || tip !== sub.group.base;
  if (stale) {
    if (sub.group) await hub.groupClose?.(sub.group);
    let g;
    try { g = await hub.groupOpen(sub.prs); }
    catch (e) {
      // The push screen refused the group branch (it holds the pull requests' text): no retry clears it. The group is dropped and each pull request goes on alone.
      if (e?.faultCause !== 'push-screen-refused') throw e;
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

// Ends a group that landed.
function finish(db, st, sub, runs, ticket) {
  // The trial of group merging: size, whether the group check passed (as it stood, before any split), the splits it needed and the time from
  // the first wait to the last merge, kept under the key trial:group:<check> (a single merge under trial:single:<run>:<pr>).
  const first = Math.min(...runs.map(r => Number(db.meta(`armed:${r}`)) || st.began));
  db.kv(`trial:group:${sub.group.pr}`, JSON.stringify({ ticket: ticket.id, trial: 'group', size: runs.length, passed: !st.splits, splits: st.splits ?? 0, ms: db.now() - first }));
  st.runs = st.runs.filter(r => !sub.runs.includes(r));
  st.queue.shift();
}
