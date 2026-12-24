// GitHub's limit on new pull requests holds only the pull request step: another ready build starts, and the runs at that step
// share one wait with one try at a time (5 minutes, doubled to 30).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { classify, isGithubLimit, isPrPace } from '../src/error-kind.mjs';
import { prLimitHold, prLimitSettle } from '../src/pr-limit.mjs';
import { SERVICES } from '../src/limiter.mjs';

const { first: PR_LIMIT_FIRST, max: PR_LIMIT_MAX } = SERVICES.github.wait, { gap: PR_PACE, max: PR_PACE_MAX, min: PR_MIN } = SERVICES.github.slow['pr.new'];

const WORDS = 'GraphQL: was submitted too quickly (createPullRequest)';
const MIN = 60_000;

test('the words of the new pull request limit are read as GitHub\'s limit', () => {
  assert.ok(isGithubLimit({ message: WORDS }));
  assert.ok(isGithubLimit({ message: 'GraphQL: You have been temporarily blocked from content creation. (createPullRequest)' }));
  assert.ok(!isGithubLimit({ message: 'GraphQL: Could not resolve to a Repository' }));
});

// Four runs at the pull request step: GitHub refuses until `open` is set; `calls` counts the asks that reached it.
function four() {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  const state = { refuse: true, calls: 0 };
  const github = { openPr: async () => { state.calls++; if (state.refuse) throw new Error(WORDS); return 'https://github.com/o/r/pull/7'; } };
  const step = builtins({ github }, {}).code['github.pr.open'];
  db.upsertTicket({ id: 'A-1', source: 'local', job: 'build', title: 'a' });
  for (const n of [1, 2, 3, 4]) db.startRun({ id: `r${n}`, ticket: 'A-1', job: 'build' });
  const ask = run => step({ db, run, key: `${run}:open`, ticket: db.ticket('A-1'), outputs: { make: { status: 'done', result: 'r' } }, step: {} }).then(v => ({ ok: v }), e => ({ e }));
  return { db, state, ask, all: () => Promise.all(['r1', 'r2', 'r3', 'r4'].map(ask)), at: ms => { t += ms; }, now: () => t };
}

test('four runs at the pull request step make one try for each wait, and the card says when the next try is', async () => {
  const f = four();
  assert.ok((await f.ask('r1')).e, 'the first refusal sets the wait');
  const first = await f.all();
  assert.equal(f.state.calls, 1, 'none of the four asks GitHub');
  assert.ok(first.every(r => r.e), 'all four are held');
  const text = first.map(r => r.e.message);
  assert.ok(text.every(m => /^GitHub takes no new pull requests for now/.test(m) && isGithubLimit({ message: m })));
  assert.ok(first.some(r => r.e.retryAt === f.now() + PR_LIMIT_FIRST && /the next try is at \d\d:\d\d UTC\.$/.test(r.e.message)), 'the trying run waits 5 minutes');
  f.at(PR_LIMIT_FIRST - 1000);
  await f.all();
  assert.equal(f.state.calls, 1, 'no ask before the wait ends');
  f.at(2000);
  const second = await f.all();
  assert.equal(f.state.calls, 2, 'one try, not four, for the second wait');
  assert.ok(second.some(r => r.e?.retryAt === f.now() + 2 * PR_LIMIT_FIRST), 'the wait doubles');
});

test('the wait doubles to 30 minutes, and a pass lets every run go on', async () => {
  const f = four();
  await f.ask('r1');
  let waits = [5 * MIN];
  f.at(5 * MIN);
  for (let i = 0; i < 4; i++) {
    const r = (await f.all()).find(x => x.e && /next try/.test(x.e.message) && x.e.retryAt - f.now() > MIN);
    waits.push(r.e.retryAt - f.now());
    f.at(waits.at(-1));
  }
  assert.deepEqual(waits, [5, 10, 20, 30, 30].map(m => m * MIN));
  assert.equal(PR_LIMIT_MAX, 30 * MIN);
  f.state.refuse = false;
  const before = f.state.calls;
  const go = await f.all();
  assert.ok(go.some(r => r.ok), 'the trying run opens its pull request');
  for (let i = 0; i < 4; i++) { await f.all(); f.at(PR_PACE_MAX); }
  assert.ok((await f.all()).every(r => r.ok), 'after a pass the others go out, each at its turn');
  assert.ok(f.state.calls > before + 1);
});

test('a run that is lost mid-try does not hold the others for ever, and another refusal leaves the wait alone', () => {
  const f = four();
  prLimitSettle(f.db, 'r1', new Error(WORDS));
  f.at(PR_LIMIT_FIRST + 1);
  assert.equal(prLimitHold(f.db, 'r1'), null, 'r1 tries');
  assert.ok(prLimitHold(f.db, 'r2'), 'r2 waits for it');
  f.at(5 * MIN + 1);
  assert.equal(prLimitHold(f.db, 'r2'), null, 'a try that never answered is taken to be lost');
  assert.equal(prLimitSettle(f.db, 'r2', new Error('GraphQL: Could not resolve to a Repository')), null, 'another fault is not this limit');
  assert.equal(prLimitHold(f.db, 'r3'), null, 'its try is given back');
});

test('new pull requests go out one turn apart, each run keeps its turn, and an open one takes none', () => {
  const f = four(), hold = (run, o) => prLimitHold(f.db, run, o);
  assert.equal(hold('r1'), null, 'the first goes at once');
  const two = hold('r2'), three = hold('r3');
  assert.equal(two.retryAt, f.now() + PR_MIN, 'a quiet start carries turns over: the next is only the least gap behind');
  assert.equal(three.retryAt, f.now() + 2 * PR_MIN);
  assert.equal(hold('r2').retryAt, two.retryAt, 'asking again does not move its turn');
  assert.equal(hold('r4', { paced: false }), null, 'an update of an open pull request waits for nothing');
  assert.ok(isPrPace(two) && !isGithubLimit(two), 'a turn is no limit, so no alarm names one');
  assert.equal(classify(two), 'transient');
  f.at(PR_MIN);
  assert.equal(hold('r2'), null);
  assert.ok(hold('r3'), 'the third still waits');
  f.at(PR_MIN);
  assert.equal(hold('r3'), null);
  f.at(10 * PR_PACE);
  assert.equal(hold('r1'), null, 'a quiet time leaves no wait');
});

test('a refusal slows the pace and passes keep it a step slower; no crowd goes out when the wait ends', () => {
  // the pace once the carried turns are used: the gap between the 5th and the 6th of six asked together
  const f = four(), gap = () => {
    const runs = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'], t = runs.map(r => prLimitHold(f.db, r)?.retryAt ?? f.now());
    f.at(10 * PR_PACE_MAX); for (const r of runs) prLimitHold(f.db, r); f.at(10 * PR_PACE_MAX);
    return t[5] - t[4];
  };
  assert.equal(gap(), PR_PACE);
  prLimitSettle(f.db, 'r1', new Error(WORDS));
  prLimitSettle(f.db, 'r2', new Error(WORDS)); // asked before the first refusal came back
  f.at(PR_LIMIT_FIRST);
  assert.equal(prLimitHold(f.db, 'r1'), null, 'one try');
  prLimitSettle(f.db, 'r1', null);
  const waits = ['r2', 'r3', 'r4'].map(r => prLimitHold(f.db, r)?.retryAt);
  assert.ok(waits.every(Boolean) && new Set(waits).size === 3, 'the three held go out apart');
  f.at(10 * PR_PACE_MAX);
  for (const r of ['r2', 'r3', 'r4']) prLimitHold(f.db, r);
  f.at(10 * PR_PACE_MAX);
  const slow = gap();
  assert.ok(slow > PR_PACE && slow <= 1.5 * PR_PACE, 'slowed once, not twice');
  for (let i = 0; i < 40; i++) prLimitSettle(f.db, 'r1', null);
  assert.equal(gap(), slow, 'passes keep the pace a step slower than the refused one: it does not go back to the pace that was refused');
});
