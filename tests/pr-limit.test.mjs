// GitHub's limit on new pull requests: the sessions that open them share one wait with one try at a time (5 minutes, doubled to 30).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { classify, isGithubLimit, isPrPace } from '../src/error-kind.mjs';
import { writeLimiter } from '../src/pr-limit.mjs';
import { SERVICES } from '../src/limiter.mjs';

const { first: PR_LIMIT_FIRST, max: PR_LIMIT_MAX } = SERVICES.github.wait, { gap: PR_PACE, max: PR_PACE_MAX, min: PR_MIN } = SERVICES.github.slow['pr.new'];

const WORDS = 'GraphQL: was submitted too quickly (createPullRequest)';
const MIN = 60_000;
const prLimitHold = (db, run, o) => writeLimiter(db).hold('pr.new', run, o), prLimitSettle = (db, run, e) => writeLimiter(db).settle('pr.new', run, e);

test('the words of the new pull request limit are read as GitHub\'s limit', () => {
  assert.ok(isGithubLimit({ message: WORDS }));
  assert.ok(isGithubLimit({ message: 'GraphQL: You have been temporarily blocked from content creation. (createPullRequest)' }));
  assert.ok(!isGithubLimit({ message: 'GraphQL: Could not resolve to a Repository' }));
});

function four() {
  let t = 1_000_000_000_000;
  return { db: open(':memory:', { now: () => t }), at: ms => { t += ms; }, now: () => t };
}

test('the wait doubles to 30 minutes, with one try for each', () => {
  const f = four(), waits = [];
  for (let i = 0; i < 5; i++) {
    waits.push(prLimitSettle(f.db, 'r1', new Error(WORDS)).retryAt - f.now());
    const held = prLimitHold(f.db, 'r2');
    assert.match(held.message, /^GitHub takes no new pull requests for now.*the next try is at \d{1,2}:\d{2} [AP]M(?: on \d{1,2} [A-Z][a-z]{2}(?: \d{4})?)?\.$/);
    assert.ok(isGithubLimit(held));
    f.at(waits.at(-1));
    assert.equal(prLimitHold(f.db, 'r1'), null, 'one try');
  }
  assert.deepEqual(waits, [5, 10, 20, 30, 30].map(m => m * MIN));
  assert.equal(PR_LIMIT_MAX, 30 * MIN);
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
