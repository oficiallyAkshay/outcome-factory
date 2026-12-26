// Green pull requests of one repository merge as a group after one check of all of them together: a bad one is found by halves and
// goes back with its log, a conflicting one is left out, a cancelled check is no failed one, and main holds the files the check read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { exec } from '../adapters/exec.mjs';

const lanes = [{ id: 'main', catchAll: true, slots: 5 }];
const turn = async c => { await c.tick(); await c.settle(); };

// A fake host: each pull request adds one file; a group is a list of pull requests whose check reads main's files plus theirs.
function setup(ids, { bad = [], conflict = [], cancelFirst = false, priority = {}, slow = 0, strict = true, refuse = () => null, onPoll = () => {}, openFails = null } = {}) {
  let t = 1000;
  const db = open(':memory:', { now: () => (t += 10) });
  const prs = {}, groups = {}, main = { files: ['base.txt'], sha: 'm0' }, log = { opened: [], checked: [], landed: [], updated: [], rerun: 0, merged: [], disarmed: [], armed: [] };
  ids.forEach((id, i) => { prs[100 + i] = { state: 'open', conflicting: false, behind: strict, armed: true, checks: { failing: [], pending: [], cancelled: [] }, branch: `b${i}`, head: `h${i}`, file: `f${i}.txt` }; });
  let next = 900;
  const shared = new Set(Object.keys(prs).map(Number)); // the pull requests, and group checks, that main changed a file of
  const github = {
    pr: async n => prs[n],
    checks: async () => ({}),
    updateBranch: async n => { log.updated.push(n); if (!strict) { shared.delete(n); prs[n].armed = false; } },
    // A repository that does not ask for branches up to date: GitHub never says behind, and main changed a file of each pull request.
    ...(!strict && {
      mainClash: async n => (shared.has(n) ? { file: 'shared.txt', pr: null } : null),
      disarmMerge: async n => { log.disarmed.push(n); prs[n].armed = false; },
      armMerge: async n => { log.armed.push(n); prs[n].armed = true; return 'armed'; },
      merge: async (n, { at } = {}) => {
        const no = refuse(n, log);
        if (no) throw no;
        assert.equal(at, prs[n].head, 'the head its group check read');
        prs[n].state = 'merged'; main.files.push(prs[n].file); main.sha = `s${n}`; log.merged.push(n); return 'merged';
      },
    }),
    baseHead: async () => main.sha,
    groupOpen: async list => {
      if (openFails) throw openFails;
      const included = list.filter(n => !conflict.includes(n)), left = list.filter(n => conflict.includes(n));
      const pr = next++;
      groups[pr] = { included, base: main.sha, files: [...main.files, ...included.map(n => prs[n].file)], polls: 0, cancelled: cancelFirst && !log.rerun };
      log.opened.push(included);
      return { pr, head: `g${pr}`, base: main.sha, ref: 'main', branch: `of-group/${pr}`, included, left, heads: Object.fromEntries(included.map(n => [n, prs[n].head])) };
    },
    groupState: async n => {
      const g = groups[n];
      onPoll({ n, g, main, shared, prs });
      if (g.polls++ <= slow) return { state: 'pending', failing: [], pending: ['gate'], cancelled: [] };
      log.checked.push({ pr: n, files: g.files });
      if (g.cancelled) return { state: 'cancelled', failing: [], pending: [], cancelled: ['run/1'] };
      const failing = g.included.filter(x => bad.includes(x));
      return failing.length ? { state: 'fail', failing: ['gate'], pending: [], cancelled: [] } : { state: 'pass', failing: [], pending: [], cancelled: [] };
    },
    rerun: async () => { log.rerun++; for (const g of Object.values(groups)) g.cancelled = false; },
    failedLog: async n => `log of group ${n}`,
    groupLand: async g => {
      assert.ok(strict, 'main is moved by hand only where branches must be up to date');
      main.files = groups[g.pr].files; main.sha = `m${log.landed.length + 1}`;
      log.landed.push(g.included);
      for (const n of g.included) prs[n].state = 'closed';
      return g.head;
    },
    groupClose: async () => {},
  };
  const { waits } = builtins({ github });
  const code = { opened: ({ db, run, ticket }) => { db.setPr(run, 100 + ids.indexOf(ticket.id)); return true; } };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } };
  const c = createController(db, { lanes, slots: 5, runbooks, code, waits });
  for (const id of ids) db.upsertTicket({ id, source: 'test', job: 'ship', outcome: id, intent: 'open', repo: 'r', priority: priority[id] ?? 0 });
  return { db, c, prs, main, log, why: id => explainer(db, layoutOf(lanes, 5, []))(db.ticket(id)),
    later: () => { t += 61000; } };
}

const settle = async s => { for (let i = 0; i < 24; i++) { await turn(s.c); s.later(); } };

test('5 green pull requests merge after one group check', async () => {
  const s = setup(['A-1', 'A-2', 'A-3', 'A-4', 'A-5']);
  await settle(s);
  assert.deepEqual(s.log.opened, [[100, 101, 102, 103, 104]]);
  assert.equal(s.log.checked.length, 1, 'one check for all five');
  assert.deepEqual(s.log.landed, [[100, 101, 102, 103, 104]]);
  assert.deepEqual(s.log.updated, [], 'no branch is brought up to date one by one');
  for (const id of ['A-1', 'A-2', 'A-3', 'A-4', 'A-5']) assert.ok(['done', 'stopped'].includes(s.db.ticket(id).stage) || s.db.run(s.db.runsOf(id)[0].id).state !== 'waiting', `${id} ended its wait`);
});

test('one bad pull request in a group of 5 is found and sent back, and the other 4 merge', async () => {
  const s = setup(['A-1', 'A-2', 'A-3', 'A-4', 'A-5'], { bad: [102] });
  await settle(s);
  assert.deepEqual(s.log.landed.flat().sort(), [100, 101, 103, 104]);
  assert.ok(!s.log.landed.flat().includes(102));
  const run = s.db.runsOf('A-3')[0].id;
  assert.equal(s.db.meta(`landed:${run}`), null);
  const fault = s.db.entries('A-3', 'fault').find(e => e.body.code === 'checks-failed');
  assert.match(fault.body.error, /^checks failed on pull request 102 in the group check on pull request \d+: gate$/, 'the bad one fails its own checks step, which sends it back to its build');
  assert.match(fault.body.checks.log, /^log of group \d+$/, 'with the log of the group check');
});

test('each group keeps its size, split count and time for the trial', async () => {
  const s = setup(['A-1', 'A-2', 'A-3'], { bad: [101] });
  await settle(s);
  const e = s.db.kvKeys('trial:group:').map(k => ({ body: JSON.parse(s.db.kv(k)) }));
  assert.ok(e.length >= 1);
  assert.ok(e.every(x => x.body.size >= 1 && x.body.splits >= 1 && x.body.ms > 0 && x.body.passed === false));
});

test('main holds exactly the files the group check read', async () => {
  const s = setup(['A-1', 'A-2', 'A-3']);
  await settle(s);
  assert.equal(s.log.checked.length, 1);
  assert.deepEqual(s.main.files, s.log.checked[0].files);
  assert.deepEqual(s.main.files, ['base.txt', 'f0.txt', 'f1.txt', 'f2.txt']);
});

test('a pull request that conflicts with the group is left out and goes on in the usual way', async () => {
  const s = setup(['A-1', 'A-2', 'A-3'], { conflict: [101] });
  await settle(s);
  assert.deepEqual(s.log.landed, [[100, 102]]);
  assert.ok(s.log.updated.includes(101), 'the left-out one is brought up to date by its turn');
});

test('a cancelled group check runs again and is not a failed one', async () => {
  const s = setup(['A-1', 'A-2'], { cancelFirst: true });
  await settle(s);
  assert.equal(s.log.rerun, 1);
  assert.deepEqual(s.log.landed, [[100, 101]]);
});

test('the card says it merges with the others and names the group check', async () => {
  const s = setup(['A-1', 'A-2', 'A-3'], { slow: 50 });
  for (let i = 0; i < 4; i++) { await turn(s.c); s.later(); }
  assert.match(s.why('A-2'), /^merges with 2 others after one check of all of them together: group check on pull request 900$/);
});

test('one armed pull request alone is not a group', async () => {
  const s = setup(['A-1']);
  await turn(s.c);
  assert.deepEqual(s.log.opened, []);
  assert.deepEqual(s.log.updated, [100]);
});

const IDS = ['A-1', 'A-2', 'A-3'];
const passing = why => Object.assign(new Error(why), { kind: 'transient' });

test('where branches need not be up to date, pull requests main changed a file of form a group and each merges on the host', async () => {
  const s = setup(IDS, { strict: false, slow: 1 });
  await settle(s);
  assert.deepEqual(s.log.opened, [[100, 101, 102]]);
  assert.equal(s.log.checked.length, 1, 'one check for all three');
  assert.deepEqual(s.log.merged, [100, 101, 102]);
  assert.deepEqual(s.log.landed, []);
  assert.deepEqual(s.log.updated, [], 'no branch is brought up to date one by one');
  assert.deepEqual([...new Set(s.log.disarmed)].sort(), [100, 101, 102], 'the automatic merge is off while the group is checked');
  assert.deepEqual(s.log.armed, []);
  for (const id of IDS) assert.notEqual(s.db.run(s.db.runsOf(id)[0].id).state, 'waiting', `${id} ended its wait`);
});

test('main moves while the group is checked: with no shared file the check stands, with one the group is checked again', async () => {
  const quiet = setup(IDS, { strict: false, slow: 3, onPoll: ({ g, main }) => { if (g.polls === 1) main.sha = 'other'; } });
  await settle(quiet);
  assert.equal(quiet.log.opened.length, 1);
  assert.deepEqual(quiet.log.merged, [100, 101, 102]);
  const hit = setup(IDS, { strict: false, slow: 3, onPoll: ({ n, g, main, shared }) => { if (n === 900 && g.polls === 1) { main.sha = 'other'; shared.add(900); } } });
  await settle(hit);
  assert.deepEqual(hit.log.opened, [[100, 101, 102], [100, 101, 102]], 'the whole group again, on the newest main');
  assert.deepEqual(hit.log.checked.map(c => c.pr), [901], 'the old check decides nothing');
  assert.deepEqual(hit.log.merged, [100, 101, 102]);
});

test('a group main changes files of a second time is checked in halves', async () => {
  let moves = 0;
  const s = setup(IDS, { strict: false, slow: 3, onPoll: ({ n, g, main, shared }) => { if (g.polls === 1 && moves < 2) { main.sha = `other${++moves}`; shared.add(n); } } });
  await settle(s);
  assert.deepEqual(s.log.opened, [[100, 101, 102], [100, 101, 102], [100, 101], [102]]);
  assert.deepEqual(s.log.merged, [100, 101, 102]);
});

test('a green group waits while main is red, and one refused pull request goes on alone', async () => {
  let red = 3;
  const wait = setup(IDS, { strict: false, refuse: () => (red-- > 0 ? passing('gate is red on main') : null) });
  await settle(wait);
  assert.equal(wait.log.opened.length, 1);
  assert.deepEqual(wait.log.merged, [100, 101, 102]);
  const alone = setup(IDS, { strict: false, refuse: n => (n === 101 ? Object.assign(new Error('its head moved'), { kind: 'refused' }) : null) });
  await settle(alone);
  assert.deepEqual(alone.log.merged, [100, 102]);
  assert.deepEqual(alone.log.updated, [101], 'it is brought up to date in its turn');
});

test('replay: a group branch the push screen refuses is dropped, and each pull request goes on alone with no fault', async () => {
  const text = 'spillproof pre-push: no settings file: private patterns not checked\nspillproof pre-push: refused: hostname x1 - private host name found (.local, .lan or .internal). It names a machine you run. Use a placeholder host.\nspillproof pre-push: refused: identity x8\nerror: failed to push some refs to \'https://example.invalid/org/swarm.git\'';
  const git = await exec('git', ['-c', `alias.screen=!f() { printf '%s\\n' "$1" >&2; exit 1; }; f`, 'screen', text]).then(() => null, x => x);
  assert.equal(git.faultCause, 'push-screen-refused');
  const s = setup(['A-1', 'A-2', 'A-3'], { openFails: git });
  await settle(s);
  assert.deepEqual(s.log.opened, [], 'no group was made');
  assert.ok(s.log.updated.includes(100), 'the turn holder is brought up to date by the usual way, one at a time');
  for (const id of ['A-1', 'A-2', 'A-3']) assert.notEqual(s.db.run(s.db.runsOf(id)[0].id).state, 'failed', `${id} did not break`);
});
