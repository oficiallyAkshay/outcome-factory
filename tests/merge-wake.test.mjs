// A waiting merge has no timer that repeats: it starts only for a change of its own pull request, its turn, the end of a red main, a
// named deadline or one safety look an hour. 45 pull requests over 3 hours with 50 merges start only the runs that need it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';

const lanes = [{ id: 'main', catchAll: true, slots: 60 }];
const turn = async c => { await c.tick(); await c.settle(); };
const MIN = 60_000, COUNT = 45;

// As the adapter's signature, it does not change because main moved.
const sign = ({ behind: _, unknown: _u, clash: _c, ...p }) => (p.state === 'open' ? JSON.stringify(p) : 'closed');
// What the adapter says next to each signature.
const flags = p => ({ closed: p.state !== 'open', conflict: !!p.conflicting, failed: p.checks.failing.length > 0, clash: !!p.clash });
// A fake GitHub: each pull request's signature is what it is now. `behind` is every open pull request once main moves.
function world({ count = COUNT, behind = false, more = {} } = {}) {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  const prs = new Map(), reads = [], looks = [], updated = [], hooks = {};
  let tip = 'm0', limit = 0;
  const fresh = n => ({ state: 'open', conflicting: false, behind, checks: { failing: [], pending: ['test'], cancelled: [] }, branch: `b${n}`, head: `h${n}` });
  const hub = {
    slug: 'o/r',
    pr: async n => { const was = structuredClone(prs.get(n)); hooks.read?.(n, prs.get(n)); return was; },
    checks: async () => ({}),
    updateBranch: async n => { updated.push(n); Object.assign(prs.get(n), { behind: false, head: `${prs.get(n).head}+`, checks: { failing: [], pending: ['test'], cancelled: [] } }); },
    prStates: async numbers => {
      looks.push(t);
      await hooks.look?.();
      if (t < limit) throw Object.assign(new Error('rate limit'), { rateLimited: true, retryAt: limit });
      return numbers.filter(n => !hooks.skip?.(n)).map(number => ({ number, signature: sign(prs.get(number)), main: tip, ...flags(prs.get(number)) }));
    },
    requiredChecks: async () => [],
    ...more,
  };
  // `reads` holds the pull request of each start of a merge wait (one job process in the engine), not the engine's own reads.
  const { waits } = builtins({ github: hub });
  const merged = waits['github.pr.merged'];
  waits['github.pr.merged'] = Object.assign(ctx => { reads.push(ctx.db.pr(ctx.run)); return merged(ctx); }, merged);
  const code = { opened: ({ db, run, ticket }) => { db.setPr(run, Number(ticket.id.split('-')[1]) + 100); return true; } };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } };
  const make = () => createController(db, { lanes, slots: 60, runbooks, code, waits, adapters: { github: hub, ...(more.mainRun && { githubFor: () => hub }) } });
  const w = { db, c: make(), prs, reads, looks, updated, hooks, hub, restart: () => { w.c = make(); }, limited: ms => { limit = t + ms; }, later: ms => { t += ms; }, move: sha => { tip = sha; }, now: () => t };
  for (let i = 1; i <= count; i++) { prs.set(100 + i, fresh(100 + i)); db.upsertTicket({ id: `A-${i}`, source: 'test', job: 'ship', outcome: `A-${i}`, intent: 'open', repo: 'r' }); }
  w.settle = async () => { for (let i = 0; i < 4; i++) await turn(w.c); };
  return w;
}
const woke = w => w.reads.splice(0);

test('45 waiting pull requests over 3 hours with 50 merges start only the runs that need it', async () => {
  const w = world();
  await w.settle(); w.later(MIN); await w.settle();
  woke(w);
  let merges = 0, own = 0, open = [...w.prs.keys()];
  // Every 30 s for 3 hours; a merge every 3.5 minutes. 45 of the 50 are these pull requests, 5 are of others: main moves each time.
  for (let step = 1; step <= 360; step++) {
    w.later(MIN / 2);
    if (step % 7 === 0 && merges < 50) {
      merges++; w.move(`m${merges}`);
      if (merges % 10 !== 0 && open.length) { const n = open.shift(); w.prs.get(n).state = 'merged'; own++; }
    }
    await turn(w.c);
  }
  await w.settle();
  const starts = woke(w);
  assert.equal(own, 45);
  assert.equal(w.db.tickets().filter(t => t.stage === 'done').length, 45);
  // 45 starts for the pull requests' own merges, and 44 for the whole hours they waited (the held alarm at 60 minutes, then the safety
  // look). A look of a minute for each wait would have been about 7,800 starts.
  assert.equal(starts.length, 45 + 44);
});

test('a run that waits for the turn starts only when it is next in line, one at a time', async () => {
  const w = world({ count: 9, behind: true });
  await w.settle();
  assert.deepEqual(w.updated, [101]);
  woke(w);
  for (let i = 0; i < 40; i++) { w.later(MIN / 2); w.move(`m${i}`); await turn(w.c); }
  assert.deepEqual([...new Set(woke(w))].filter(n => n !== 101), [], 'only the holder reads while main moves');
  w.prs.get(101).state = 'merged';
  w.later(MIN / 2); await w.settle();
  assert.deepEqual(w.updated, [101, 102]);
  assert.deepEqual([...new Set(woke(w))].sort(), [101, 102]);
});

test('a spent limit wakes nothing and the look comes back at its reset, also after a restart', async () => {
  const w = world({ count: 3 });
  await w.settle(); w.later(MIN); await w.settle();
  woke(w);
  w.limited(10 * MIN);
  w.restart();
  w.prs.get(102).state = 'merged';
  w.later(MIN); await w.settle();
  const looks = w.looks.length;
  for (let i = 0; i < 16; i++) { w.later(MIN / 2); await turn(w.c); }
  assert.equal(w.looks.length, looks, 'no look before the reset');
  assert.deepEqual(woke(w), []);
  w.later(2 * MIN); await w.settle();
  assert.deepEqual([...new Set(woke(w))], [102]);
});

test('a wait on a red main starts when the red ends, and not before', async () => {
  const w = world({ count: 3, behind: true });
  w.db.kv('mainred:o/r', JSON.stringify({ red: true, since: 1 }));
  await w.settle();
  assert.deepEqual(w.updated, []);
  woke(w);
  for (let i = 0; i < 40; i++) { w.later(MIN / 2); await turn(w.c); }
  assert.deepEqual(woke(w), []);
  w.db.kv('mainred:o/r', JSON.stringify({ red: false }));
  w.later(MIN / 2); await w.settle();
  assert.deepEqual(w.updated, [101]);
});

test('a green pull request a moved main leaves behind is brought up to date at once, one at a time', async () => {
  const w = world({ count: 3 });
  for (const p of w.prs.values()) p.checks.pending = [];
  await w.settle(); w.later(MIN); await w.settle();
  woke(w);
  for (const p of w.prs.values()) p.behind = true;
  w.move('m1');
  w.later(MIN / 2); await w.settle();
  assert.equal(w.updated.length, 1);
  assert.equal(new Set(woke(w)).size, 1);
});

test('when the first of the waiting ones merged and moved main, another is brought up to date', async () => {
  const w = world({ count: 3 });
  for (const p of w.prs.values()) p.checks.pending = [];
  await w.settle(); w.later(MIN); await w.settle();
  w.prs.get(101).state = 'merged';
  w.prs.get(102).behind = true; w.prs.get(103).behind = true;
  w.move('m1');
  w.later(MIN / 2); await w.settle();
  assert.equal(w.updated.length, 1);
});

const question = (w, id) => w.db.addEntry({ ticket: id, kind: 'question', key: `q:${id}`, body: { text: 'Which way?', choices: [{ label: 'a' }] } });

test('the look hands the turn out, so a run that cannot start never blocks the line', async () => {
  const w = world({ count: 4, behind: true });
  await w.settle(); w.later(MIN); await w.settle();
  assert.deepEqual(w.updated, [101]);
  question(w, 'A-2'); // it cannot start until the question is answered
  woke(w);
  w.prs.get(101).state = 'merged';
  w.later(MIN / 2); await w.settle();
  assert.deepEqual(w.updated, [101, 103]);
});

test('an urgent pull request that waits on its checks holds the others for TURN_MS, not for ever', async () => {
  const w = world({ count: 3, behind: true });
  w.prs.get(103).behind = false;
  w.db.upsertTicket({ id: 'A-3', source: 'test', priority: 1 });
  await w.settle(); w.later(MIN); await w.settle();
  assert.deepEqual(w.updated, [101]); // the first one had the turn before the urgent one was in line
  // 45 minutes for the first, 45 for the urgent one (handed by the look, though nothing woke it), then the next that waits.
  for (let i = 0; i < 188; i++) { w.later(MIN / 2); await turn(w.c); }
  await w.settle();
  assert.deepEqual(w.updated, [101, 102]);
});

test('a change between the run\'s own read and the first look is not lost', async () => {
  const w = world({ count: 1 });
  let first = true;
  w.hooks.read = (n, p) => { if (first) { first = false; p.checks.pending = []; } };
  await w.settle(); w.later(MIN / 2); await w.settle();
  assert.equal(woke(w).length, 2);
});

test('a run that waits for the turn wakes when its own pull request closes, conflicts or fails', async () => {
  for (const change of [{ state: 'merged' }, { conflicting: true }, { checks: { failing: ['test'], pending: [], cancelled: [] } }]) {
    const w = world({ count: 4, behind: true });
    await w.settle(); w.later(MIN); await w.settle();
    woke(w);
    Object.assign(w.prs.get(103), change);
    w.later(MIN / 2); await w.settle();
    assert.ok(woke(w).includes(103), JSON.stringify(change));
  }
});

test('a new clash with main wakes an armed pull request on its checks at once', async () => {
  const w = world({ count: 3 });
  await w.settle(); w.later(MIN); await w.settle();
  woke(w);
  w.prs.get(102).clash = true;
  w.later(MIN / 2); await w.settle();
  assert.deepEqual([...new Set(woke(w))], [102]);
});

test('a mergeable state GitHub has not worked out yet is read again shortly, and brings nothing up to date', async () => {
  const w = world({ count: 2, behind: true });
  for (const p of w.prs.values()) Object.assign(p, { behind: false, unknown: true });
  await w.settle();
  assert.deepEqual(w.updated, []);
  for (const p of w.prs.values()) Object.assign(p, { behind: true, unknown: false }); // GitHub has its answer; no signature changes
  w.later(MIN); await w.settle();
  assert.deepEqual(w.updated, [101]);
});

test('the look runs beside the tick, one at a time for a repository', async () => {
  const w = world({ count: 2 });
  await w.settle(); w.later(MIN); await w.settle();
  let release;
  w.hooks.look = () => new Promise(ok => { release = ok; });
  const before = w.looks.length;
  w.later(MIN);
  await w.c.tick(); // does not wait for the look
  w.later(MIN);
  await w.c.tick();
  assert.equal(w.looks.length, before + 1);
  w.hooks.look = null;
  release();
  await w.c.settle();
});

// 45 pull requests of a repository that merges only branches up to date: one merge a minute, one pull request that cannot start, one in
// conflict and one GitHub cannot answer for at first. After each merge the next one is brought up to date within a minute.
test('45 waiting pull requests, one merge a minute: the next one starts within a minute and few runs wake', async () => {
  const w = world({ behind: true });
  await w.settle(); w.later(MIN); await w.settle();
  question(w, 'A-2');
  w.prs.get(103).conflicting = true;
  let unknown = 2;
  w.hooks.read = n => { if (n === 104 && w.prs.get(104).unknown && !--unknown) w.prs.get(104).unknown = false; };
  w.prs.get(104).unknown = true;
  woke(w);
  const gaps = [];
  let merges = 0, seen = 0, mergedAt = null;
  for (let step = 0; step < 240 && (merges < 30 || mergedAt !== null); step++) {
    w.later(MIN / 2);
    for (let i = 0; i < 3; i++) await turn(w.c);
    if (mergedAt !== null && w.updated.length > seen) { gaps.push(w.now() - mergedAt); mergedAt = null; }
    // The one brought up to date last passes its checks and GitHub merges it a minute later: main moves, the others fall behind.
    const n = w.updated.at(-1);
    if (step % 2 === 1 && merges < 30 && mergedAt === null && w.prs.get(n)?.state === 'open') {
      merges++; w.move(`m${merges}`); mergedAt = w.now(); seen = w.updated.length;
      w.prs.get(n).state = 'merged';
      for (const p of w.prs.values()) if (p.state === 'open') p.behind = true;
    }
  }
  const starts = woke(w).length;
  console.log(`merges ${merges}, wake-ups ${starts}, merge to next start: at most ${Math.max(...gaps) / 1000} s`);
  assert.equal(merges, 30);
  assert.ok(Math.max(...gaps) <= MIN, `a merge was followed by a start only after ${Math.max(...gaps) / 1000} s`);
  assert.ok(starts <= 200, `${starts} wake-ups for 30 merges`);
});

test('a main that turns red on a tip already looked at takes the armed merges off within 10 minutes, and nothing polls it when no merge waits', async () => {
  let main = { sha: 'm0', tip: 'm0', conclusion: 'success' }, reads = 0;
  const off = [];
  const w = world({ count: 2, more: { requiredChecks: async () => ['gate'], mainRun: async () => { reads++; return main; }, runFailures: async () => ({ tests: [], log: '' }), disarmMerge: async n => { off.push(n); } } });
  await w.settle(); w.later(MIN); await w.settle();
  for (const run of w.db.runsIn('waiting')) w.db.setStep(run.id, 'open', 'done', 'armed');
  const go = async minutes => { for (let i = 0; i < minutes * 2; i++) { w.later(MIN / 2); await turn(w.c); } };
  main = { sha: 'm0', tip: 'm1', conclusion: 'success' }; w.move('m1'); // the new tip's checks still run
  await go(11);
  assert.deepEqual(off, []);
  main = { sha: 'm1', tip: 'm1', conclusion: 'failure' };
  await go(10.5);
  assert.deepEqual(off.sort(), [101, 102]);
  for (const p of w.prs.values()) p.state = 'merged';
  await go(1); await w.settle();
  assert.equal(w.db.runsIn('waiting').length, 0);
  main = { sha: 'm1', tip: 'm2', conclusion: 'success' };
  reads = 0;
  await go(60);
  assert.equal(reads, 0);
});

test('a finished green tip is read once in an hour while merges wait', async () => {
  let reads = 0;
  const w = world({ count: 2, more: { requiredChecks: async () => ['gate'], mainRun: async () => { reads++; return { sha: 'm0', tip: 'm0', conclusion: 'success' }; } } });
  await w.settle(); w.later(11 * MIN); await w.settle();
  reads = 0;
  for (let i = 0; i < 80; i++) { w.later(MIN / 2); await turn(w.c); }
  assert.equal(reads, 0);
});

test('a pull request the look could not read is not woken, and the others are', async () => {
  const w = world({ count: 3 });
  await w.settle(); w.later(MIN); await w.settle();
  woke(w);
  w.hooks.skip = n => n === 102;
  w.prs.get(103).state = 'merged';
  w.later(MIN / 2); await w.settle();
  assert.deepEqual([...new Set(woke(w))], [103]);
});
