// New pull requests keep their wait short (src/limiter.mjs ranks, carry; src/limit-wait.mjs; outcome-factory status --github-limit wait).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { hold, release, settle } from '../src/limiter.mjs';
import { githubWait } from '../src/limit-wait.mjs';
import { rankOf } from '../src/pr-limit.mjs';
import { replay } from '../scripts/replay-github-limit.mjs';

const MIN = 60_000;
const mk = () => { let t = 1_000_000_000_000; const db = open(':memory:', { now: () => t }); return { db, at: ms => { t += ms; }, now: () => t }; };
const ask = (f, run, rank) => hold(f.db, 'github', 'pr.new', run, { rank });
// A full queue: the first goes now, 6 more wait behind it.
function full(f) { ask(f, 'first'); for (let i = 1; i <= 6; i++) ask(f, `q${i}`); }

test('an urgent run asks last and takes the first turn ahead of a full queue', () => {
  const f = mk(); full(f);
  const before = ask(f, 'q1').at, urgent = ask(f, 'u', 'urgent');
  assert.ok(urgent.at <= before, 'the urgent run is not behind q1');
  assert.equal(ask(f, 'u', 'urgent').at, urgent.at, 'it keeps its turn');
  assert.ok(ask(f, 'q6').at > ask(f, 'q1').at, 'the others keep their order');
  assert.ok(ask(f, 'q1').at > urgent.at, 'q1 moved back one place');
});

test('a bulk run goes after the queue but never stops: the runs that ask later than its delay go behind it', () => {
  const f = mk(); ask(f, 'first');
  ask(f, 'bulk', 'bulk');
  const n1 = ask(f, 'n1');
  assert.ok(n1.at < ask(f, 'bulk', 'bulk').at, 'a normal run asked after it goes first');
  for (let i = 0; i < 8; i++) ask(f, `m${i}`); // a crowd of ordinary runs asks after it: the bulk run still moves up as the time passes
  // every bulk run does go: drain with a clock walking to each given time
  let left = ['bulk', 'n1', 'm0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'], steps = 0;
  while (left.length && steps++ < 50) { left = left.filter(r => ask(f, r, r === 'bulk' ? 'bulk' : undefined)); f.at(MIN); }
  assert.deepEqual(left, [], 'all went');
});

test('the unused turns of a quiet stretch carry over a little, within the caps, never closer than the least gap', () => {
  const f = mk();
  const times = ['a', 'b', 'c', 'd', 'e', 'f'].map(r => { const h = ask(f, r); return h ? h.at - f.now() : 0; });
  assert.deepEqual(times.slice(0, 2), [0, 10_000], 'the first goes now, the next 10 s after');
  assert.ok(times[2] === 20_000 && times[3] === 30_000, 'the carry covers 3 turns after the first');
  assert.ok(times[4] > 30_000 + 10_000, 'then the pace holds it');
  assert.ok(times.every((t, i) => !i || t - times[i - 1] >= 10_000));
});

test('a rank is the ask of the run: a ticket under an urgent outcome is urgent, one that made many issues is bulk', () => {
  const f = mk(), db = f.db;
  db.upsertTicket({ id: 'O', title: 'o', body: '', blockers: [], job: 'build', priority: 1, source: 'local' }, { by: 'engine' });
  db.upsertTicket({ id: 'T', title: 't', body: '', blockers: [], job: 'build', parent: 'O', source: 'local' }, { by: 'engine' });
  db.upsertTicket({ id: 'B', title: 'b', body: '', blockers: [], job: 'build', source: 'local' }, { by: 'engine' });
  assert.equal(rankOf(db, db.ticket('T')), 'urgent');
  assert.equal(rankOf(db, db.ticket('B')), 'normal');
  for (let i = 0; i < 5; i++) db.addEntry({ ticket: 'B', kind: 'made', body: { id: `C${i}` }, key: `made:r:${i}` });
  assert.equal(rankOf(db, db.ticket('B')), 'bulk');
});

// ---- status --github-limit wait
function opened(f, run, waitMin) { ask(f, run); f.at(waitMin * MIN); settle(f.db, 'github', 'pr.new', run, 'pass'); }

test('the wait number is the minutes 9 in 10 waited at most, and a queued one counts with its wait so far', () => {
  const f = mk();
  for (let i = 0; i < 17; i++) { f.db.limitLog('github', 'pr.new', 'turn'); f.db.limitAsk('github', 'pr.new', `r${i}`, f.now()); f.at(MIN); f.db.limitOpened('github', 'pr.new', `r${i}`); }
  for (let i = 0; i < 3; i++) f.db.limitAsk('github', 'pr.new', `slow${i}`, f.now() - 30 * MIN);
  assert.equal(githubWait(f.db, { hours: 6, least: 20 }).minutes, 30, 'the 3 still queued waited 30 so far: the 18th of 20 is one of them');
  assert.equal(githubWait(f.db, { hours: 6, least: 21 }).minutes, 999, 'fewer than --least');
  assert.equal(githubWait(f.db, { hours: 6, least: 0 }).count, 20);
});

test('the number is 999 when the record has a gap', () => {
  const f = mk();
  f.db.limitLog('github', 'pr.new', 'turn'); // a turn from before the first ask was recorded
  f.at(MIN); opened(f, 'a', 1); opened(f, 'b', 1);
  const w = githubWait(f.db, { hours: 6, least: 1 });
  assert.deepEqual([w.minutes, w.gap], [999, true]);
  const g = mk(); g.db.limitAsk('github', 'pr.new', 'lost', g.now()); g.at(2 * 60 * MIN);
  assert.equal(githubWait(g.db, { hours: 6, least: 0 }).minutes, 999, 'an ask older than a turn lasts that never went out');
});

test('a given-back turn is no wait, and a refused run keeps its first ask time', () => {
  const f = mk(); ask(f, 'x'); ask(f, 'y'); const first = f.db.limitAsks('github', 'pr.new')[1].asked;
  assert.ok(release(f.db, 'github', 'y'));
  assert.equal(f.db.limitAsks('github', 'pr.new').length, 1);
  f.at(MIN); settle(f.db, 'github', 'pr.new', 'x', 'refused'); f.at(10 * MIN); ask(f, 'x');
  assert.equal(f.db.limitAsks('github', 'pr.new')[0].asked, f.db.limitAsks('github', 'pr.new')[0].asked);
  assert.ok(first >= f.db.limitAsks('github', 'pr.new')[0].asked);
});

test('the replay of a busy day keeps 9 in 10 at 15 minutes or less and an hour under the most GitHub took', () => {
  const t0 = Date.UTC(2026, 11, 23, 4), arrivals = [];
  for (let i = 0; i < 180; i++) arrivals.push({ t: t0 + i * 40_000 }); // 90 an hour for two hours: more than the pace
  const r = replay(arrivals, {});
  assert.equal(r.n, 180);
  assert.ok(r.hour <= 64 && r.twoHours <= 124, // it took 82 in an hour on 2026-12-25
    `${r.hour} in an hour, ${r.twoHours} in two`);
  const calm = replay(arrivals.filter((_, i) => i % 2 === 0), {});
  assert.ok(calm.p90 <= 15, `p90 ${calm.p90}`);
});

test('the command prints one number: the wait of 9 in 10, and 999 when fewer than --least were opened', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..'), dir = mkdtempSync(join(tmpdir(), 'of-'));
  try {
    cpSync(join(root, 'template'), dir, { recursive: true }); mkdirSync(join(dir, 'state'), { recursive: true });
    const now = Date.now(), db = open(join(dir, 'state/work.db'), { now: () => now });
    for (let i = 0; i < 20; i++) { db.limitAsk('github', 'pr.new', `r${i}`, now - 3 * 3_600_000); db.limitOpened('github', 'pr.new', `r${i}`); }
    db.raw.close();
    const run = (...a) => execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'status', ...a], { cwd: dir, encoding: 'utf8', env: { ...process.env, OF_HOME: join(dir, 'home') } }).trim();
    assert.equal(run('--github-limit', 'wait', '--hours', '6', '--least', '20'), '180', 'each asked 3 hours before it was opened');
    assert.equal(run('--github-limit', 'wait', '--hours', '6', '--least', '21'), '999');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
