// The limiter under restarts, races, lost answers and bad clocks: every turn is kept or given back once, never given twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { hold, settle, release, SERVICES } from '../src/limiter.mjs';
import { writeLimiter, namedWait } from '../src/pr-limit.mjs';
import { github as realGithub, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);
// The fakes here are written in the words of `gh pr view`: the adapter reads over REST.
const github = opts => realGithub({ ...opts, ...(opts.run && { run: viaPrView(opts.run) }) });

const MIN = 60_000, { first: FIRST, max: MAX } = SERVICES.github.wait, { gap: GAP, max: GAPMAX, min: LEAST, carry: CARRY } = SERVICES.github.slow['pr.new'];
// The n-th turn asked for together from a quiet start: the carried ones come the least gap apart, then one gap apart.
const slot = n => (n <= CARRY / GAP ? n * LEAST : (n - CARRY / GAP) * GAP);
const clock = () => { let t = 1_000_000_000_000; return { now: () => t, at: ms => { t += ms; }, set: v => { t = v; } }; };
const mem = c => open(':memory:', { now: c.now });
const stateOf = db => JSON.parse(db.kv('limiter:github'));
const atsOf = db => Object.values(stateOf(db).turns).map(t => t.at);

test('a turn is never given twice: ten runs asking in the same moment, again and again, each get one distinct time', () => {
  const c = clock(), db = mem(c), runs = Array.from({ length: 10 }, (_, i) => `r${i}`);
  for (const r of runs) hold(db, 'github', 'pr.new', r);
  for (let round = 0; round < 2; round++) for (const r of runs.slice(1)) hold(db, 'github', 'pr.new', r); // held runs ask again: they keep their turn
  const at = atsOf(db);
  assert.equal(at.length, 9, 'one went at once, nine hold a turn');
  assert.equal(new Set(at).size, 9, 'no two runs hold the same time');
  const sorted = [...at].sort((a, b) => a - b);
  sorted.forEach((x, i) => assert.equal(x, c.now() + slot(i + 1), 'carried turns the least gap apart, then one gap apart'));
  // each goes at its turn, once: after it went, asking again takes a NEW turn behind the others
  c.at(GAP);
  assert.equal(hold(db, 'github', 'pr.new', 'r1'), null);
  assert.equal(atsOf(db).length, 8, 'the turn that went is spent');
  assert.ok(hold(db, 'github', 'pr.new', 'r1'), 'a retry takes a new turn');
  assert.equal(new Set(atsOf(db)).size, 9);
});

test('a restart at each step keeps the turns: a database reopened gives the same turns, none lost and none twice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lim-')), c = clock(), file = join(dir, 'e.db');
  try {
    let db = open(file, { now: c.now });
    hold(db, 'github', 'pr.new', 'a'); const b = hold(db, 'github', 'pr.new', 'b'), cc = hold(db, 'github', 'pr.new', 'c');
    db.close?.(); db = open(file, { now: c.now }); // killed and started again
    assert.equal(hold(db, 'github', 'pr.new', 'b').at, b.at, 'b keeps its turn');
    assert.equal(hold(db, 'github', 'pr.new', 'c').at, cc.at, 'c keeps its turn');
    const d = hold(db, 'github', 'pr.new', 'd');
    assert.equal(d.at, cc.at + LEAST, 'a new run goes behind them');
    // a refusal, then a restart in the wait: the wait stands, and the turns are taken back
    settle(db, 'github', 'pr.new', 'a', 'refused');
    db.close?.(); db = open(file, { now: c.now });
    assert.equal(hold(db, 'github', 'pr.new', 'b').kind, 'wait');
    assert.deepEqual(atsOf(db), [], 'every turn was taken back at the refusal');
    c.at(FIRST + 1);
    assert.equal(hold(db, 'github', 'pr.new', 'b'), null, 'one tries first');
    for (const r of ['c', 'd']) assert.equal(hold(db, 'github', 'pr.new', r).why, 'another run tries first', 'the rest wait for it');
    db.close?.(); db = open(file, { now: c.now }); // killed during the try
    assert.ok(hold(db, 'github', 'pr.new', 'c'), 'the trial still stands after a restart');
    c.at(5 * MIN + 1);
    assert.equal(hold(db, 'github', 'pr.new', 'c'), null, 'a lost try is given up, the next run tries');
    settle(db, 'github', 'pr.new', 'c', 'pass');
    const out = ['b', 'd', 'e', 'f'].map(r => hold(db, 'github', 'pr.new', r));
    assert.ok(out.every(Boolean), 'after a pass no crowd goes at once');
    assert.equal(new Set(out.map(x => x.at)).size, 4, 'each has its own time, one gap apart');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a run that ends or is lost gives its turn back once, and the runs behind it move up', () => {
  const c = clock(), db = mem(c);
  hold(db, 'github', 'pr.new', 'a'); const b = hold(db, 'github', 'pr.new', 'b'), cc = hold(db, 'github', 'pr.new', 'c');
  assert.equal(release(db, 'github', 'b'), true);
  assert.equal(release(db, 'github', 'b'), false, 'given back once only');
  assert.equal(release(db, 'github', 'never-asked'), false);
  assert.equal(hold(db, 'github', 'pr.new', 'c').at, cc.at, 'c keeps the turn it holds');
  assert.equal(hold(db, 'github', 'pr.new', 'z').at, cc.at + LEAST, 'the freed turn was not given a second time');
  assert.ok(b.at < cc.at);
  release(db, 'github', 'c'); release(db, 'github', 'z');
  assert.deepEqual(atsOf(db), []);
  assert.equal(stateOf(db).next['pr.new'], undefined, 'the pace of the kind is free again');
  assert.equal(stateOf(db).stamps.length, 1, 'only the turn that went still counts against the caps');
});

test('a run that ends through the database gives its turn back', () => {
  const c = clock(), db = mem(c);
  db.upsertTicket({ id: 'A-1', source: 'local', job: 'build', title: 'a' });
  db.startRun({ id: 'r1', ticket: 'A-1', job: 'build' });
  hold(db, 'github', 'pr.new', 'x'); hold(db, 'github', 'pr.new', 'r1');
  assert.deepEqual(Object.keys(stateOf(db).turns), ['r1']);
  db.moveRun('r1', ['queued', 'running', 'interrupted'], 'cancelled', { by: undefined });
  assert.deepEqual(Object.keys(stateOf(db).turns), [], 'its turn went back when it ended');
});

test('several refusals at one moment slow the pace once and set one wait', () => {
  const c = clock(), db = mem(c);
  for (const r of ['a', 'b', 'c', 'd', 'e']) hold(db, 'github', 'pr.new', r);
  const out = ['a', 'b', 'c', 'd', 'e'].map(r => settle(db, 'github', 'pr.new', r, 'refused'));
  assert.ok(out.every(x => x.at === c.now() + FIRST), 'one wait for all');
  const s = stateOf(db);
  assert.equal(s.wait, FIRST, 'the wait did not double');
  assert.equal(s.gaps['pr.new'], GAP * 1.5, 'the pace slowed by half once, not five times');
});

test('GitHub\'s own wait is kept to, capped at the longest wait of the row', () => {
  for (const [after, want] of [[12 * MIN, 12 * MIN], [MIN, MIN], [3 * 60 * MIN, MAX]]) {
    const c = clock(), db = mem(c);
    hold(db, 'github', 'pr.new', 'a'); hold(db, 'github', 'pr.new', 'b');
    const a = settle(db, 'github', 'pr.new', 'a', 'refused', { after });
    const b = settle(db, 'github', 'pr.new', 'b', 'refused', { after: after / 2 });
    assert.equal(a.at - c.now(), want, `after ${after}`);
    assert.equal(b.at, a.at, 'the second refusal at the same moment changes nothing');
    assert.equal(stateOf(db).gaps['pr.new'], GAP * 1.5);
  }
  assert.equal(namedWait({ retryAfter: 90 }), 90_000);
  assert.equal(namedWait({ message: 'Please try again in 7 minutes' }), 7 * MIN);
  assert.equal(namedWait({ message: 'retry after 30 seconds' }), 30_000);
  assert.equal(namedWait(new Error('boom')), 0);
  // through the adapter limiter: the error's words carry the time
  const c = clock(), db = mem(c), lim = writeLimiter(db);
  lim.hold('pr.new', 'a');
  const held = lim.settle('pr.new', 'a', new Error('was submitted too quickly (createPullRequest). Try again in 11 minutes'));
  assert.equal(held.retryAt, c.now() + 11 * MIN);
});

test('the pace comes back to a step below the one that was refused', () => {
  const c = clock(), db = mem(c);
  hold(db, 'github', 'pr.new', 'a'); settle(db, 'github', 'pr.new', 'a', 'refused'); settle(db, 'github', 'pr.new', 'a', 'refused');
  c.at(FIRST + 1); hold(db, 'github', 'pr.new', 'b'); settle(db, 'github', 'pr.new', 'b', 'refused'); // the try failed: wait doubles, pace slows again
  const refused = stateOf(db).gaps['pr.new'];
  assert.ok(refused > GAP * 1.5 && refused <= GAPMAX);
  c.at(2 * FIRST + 1); hold(db, 'github', 'pr.new', 'c'); settle(db, 'github', 'pr.new', 'c', 'pass');
  assert.ok(stateOf(db).gaps['pr.new'] <= refused, 'a pass never slows the pace');
  assert.ok(stateOf(db).gaps['pr.new'] >= refused / 1.5 * 1.5 - 1 && stateOf(db).gaps['pr.new'] > GAP, 'but not in one leap to the start');
});

test('after one refusal at the base gap, 50 passes keep the gap at least 1.5 times the refused gap', () => {
  const c = clock(), db = mem(c);
  hold(db, 'github', 'pr.new', 'a'); settle(db, 'github', 'pr.new', 'a', 'refused');
  c.at(FIRST + 1);
  for (let i = 0; i < 50; i++) { const r = `p${i}`; hold(db, 'github', 'pr.new', r); settle(db, 'github', 'pr.new', r, 'pass'); c.at(5 * MIN); }
  assert.ok(stateOf(db).gaps['pr.new'] >= GAP * 1.5);
});

test('the floor goes back one step only after six hours with no refusal', () => {
  const c = clock(), db = mem(c), HOURS = 60 * MIN;
  hold(db, 'github', 'pr.new', 'a'); settle(db, 'github', 'pr.new', 'a', 'refused');
  c.at(FIRST + 1); hold(db, 'github', 'pr.new', 'b'); settle(db, 'github', 'pr.new', 'b', 'refused'); // refused at 1.5x: the floor is 2.25x
  const pass = r => { c.at(FIRST + 1); hold(db, 'github', 'pr.new', r); settle(db, 'github', 'pr.new', r, 'pass'); return stateOf(db).gaps['pr.new']; };
  const top = GAP * 2.25;
  assert.equal(pass('p1'), top);
  c.at(5 * HOURS);
  assert.equal(pass('p2'), top, 'under six hours: the floor stands');
  c.at(1.5 * HOURS);
  const g = pass('p3');
  assert.ok(g < top && g >= GAP * 1.5, 'after six calm hours the floor is one step lower, not at the base');
  for (let i = 0; i < 60; i++) assert.ok(pass(`q${i}`) >= GAP * 1.5, 'and it stays at that step');
  c.at(6 * HOURS);
  for (let i = 0; i < 80; i++) pass(`z${i}`);
  assert.equal(stateOf(db).gaps['pr.new'], GAP, 'a second calm run brings it back to the base gap');
});

test('a bad clock does not hold the writers for ever: times far ahead are cut back', () => {
  const c = clock(), db = mem(c);
  hold(db, 'github', 'pr.new', 'a'); hold(db, 'github', 'pr.new', 'b'); settle(db, 'github', 'pr.new', 'a', 'refused');
  const t0 = c.now(); c.set(t0 + 10 * 24 * 60 * MIN); // the clock jumps ahead
  hold(db, 'github', 'pr.new', 'a'); settle(db, 'github', 'pr.new', 'a', 'pass'); hold(db, 'github', 'pr.new', 'q'); hold(db, 'github', 'pr.new', 'r');
  c.set(t0); // and back
  const h = hold(db, 'github', 'pr.new', 'x');
  assert.ok(h === null || h.at - c.now() <= 60 * MIN, 'no turn is more than an hour away');
  for (const t of atsOf(db)) assert.ok(t - c.now() <= 60 * MIN + GAPMAX);
  assert.ok(stateOf(db).until - c.now() <= MAX);
  assert.ok(stateOf(db).stamps.every(x => x - c.now() <= 60 * MIN));
});

test('the times come from the database, never the machine: a moved database clock moves the turns', () => {
  const c = clock(), db = mem(c), real = Date.now();
  c.set(real + 30 * 24 * 60 * MIN);
  hold(db, 'github', 'pr.new', 'a'); const b = hold(db, 'github', 'pr.new', 'b');
  assert.equal(b.at, c.now() + LEAST);
  assert.ok(Math.abs(b.at - real) > 10 * 24 * 60 * MIN, 'the clock is far from the machine clock');
  c.at(GAP); assert.equal(hold(db, 'github', 'pr.new', 'b'), null);
});

test('a write whose answer was lost looks on GitHub first: no second pull request, no second comment', async () => {
  const c = clock(), db = mem(c), limiter = writeLimiter(db), calls = [];
  const prs = [];
  let lose = true;
  const run = async (cmd, args) => {
    calls.push(args.slice(0, 2).join(' '));
    const head = /pulls\?state=open&head=[^:]*:([^&]+)/.exec(args[1] ?? '')?.[1];
    if (head) return JSON.stringify(prs.filter(p => p.head === decodeURIComponent(head) && p.state === 'open').map(p => ({ number: p.number, html_url: p.url, body: p.body, head: { ref: p.head } })));
    if (args[0] === 'pr' && args[1] === 'create') {
      prs.push({ number: 7, head: args[args.indexOf('--head') + 1], state: 'open', url: 'https://github.com/o/r/pull/7', body: 'b' });
      if (lose) { lose = false; throw new Error('read tcp: connection reset by peer'); } // created, but the answer was lost
      return 'https://github.com/o/r/pull/7\n';
    }
    if (args[0] === 'pr' && args[1] === 'comment') { prs.comments = (prs.comments ?? 0) + 1; return ''; }
    return '[]';
  };
  const hub = github({ repo: 'o/r', run, limiter });
  await assert.rejects(() => hub.openPr({ branch: 'of/x', title: 't', body: 'b' }), /connection reset/);
  c.at(GAP * 2); // a retry takes a new turn, and looks first
  const url = await hub.openPr({ branch: 'of/x', title: 't', body: 'b' });
  assert.equal(url, 'https://github.com/o/r/pull/7');
  assert.equal(calls.filter(x => x === 'pr create').length, 1, 'one pull request was made');
  assert.equal(prs.length, 1);
});

test('a comment whose answer was lost is found by its mark and not posted again', async () => {
  const { githubIssues } = await import('../adapters/tracker/github-issues.mjs');
  const { fakeGithubIssues } = await import('./fixtures/fake-github-issues.mjs');
  const c = clock(), db = mem(c), api = fakeGithubIssues();
  const tracker = githubIssues({ apiKey: 'test-key', repo: 'o/r', team: 'GH', fetchImpl: api.fetchImpl, limiter: writeLimiter(db) });
  api.add({ title: 'A', labels: ['for-of'] });
  await tracker.comment('GH-1', 'hello', 'k1');
  c.at(GAP);
  await tracker.comment('GH-1', 'hello', 'k1'); // the answer was lost, so the step asks again
  const issue = await tracker.read('GH-1');
  const n = JSON.stringify(issue).split('hello').length - 1;
  assert.ok(n <= 1, 'one comment holds the text');
});

test('a push takes no room in the hour, whatever comes of it, and never gives back the room of another write', () => {
  const c = clock(), db = mem(c), l = writeLimiter(db), stamps = () => stateOf(db).stamps?.length ?? 0;
  const here = new Error('git exited 1: spillproof pre-push: no settings file: private patterns not checked\nspillproof pre-push: refused: owner-remark x3\nerror: failed to push some refs');
  const go = (kind, e) => { assert.equal(l.hold(kind, 'push:a', {}), null); l.settle(kind, 'push:a', e); c.at(1000); };
  go('comment', null);
  assert.equal(stamps(), 1);
  for (let i = 0; i < 500; i++) go('git.push', i % 2 ? here : null); // more than the hour allows, and none waits
  assert.equal(stamps(), 1);
  go('comment', here);
  assert.equal(stamps(), 2);
});

test('a turn nobody took is given up after five minutes and its room goes to the next write', () => {
  const c = clock(), db = mem(c), rows = { toyhub: { perMinute: 100, perHour: 3, wait: { first: 60_000, max: 240_000 } } };
  const go = (kind, run) => hold(db, 'toyhub', kind, run, { rows });
  for (const x of ['a', 'b', 'c']) assert.equal(go('merge', x), null);
  const left = go('merge', 'gone'); // its turn comes when the hour of the first ends, and it never comes back for it
  c.at(left.at - c.now() + 1000);
  assert.equal(go('merge', 'd'), null); assert.equal(go('merge', 'e'), null);
  assert.equal(go('status', 'f')?.kind, 'pace', 'the hour is full: the left turn still counts');
  c.at(6 * 60_000);
  assert.equal(go('merge', 'g'), null, 'its room is free again');
});
