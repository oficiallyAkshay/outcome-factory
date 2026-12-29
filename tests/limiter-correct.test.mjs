// The limiter gives back every turn of a finished run, gives one trial, and keeps its tables small.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { hold, settle, release, setEnabled, KEEP } from '../src/limiter.mjs';

const clock = () => { let t = 1_000_000_000_000; return { now: () => t, at: ms => { t += ms; } }; };
const stateOf = db => JSON.parse(db.kv('limiter:github'));

test('a finished run leaves no held turn, whatever key its turn was taken under', () => {
  const c = clock(), db = open(':memory:', { now: c.now });
  hold(db, 'github', 'pr.new', 'job:run9:a'); // goes at once
  hold(db, 'github', 'pr.new', 'job:run9:b'); // held: keeps a turn
  hold(db, 'github', 'pr.new', 'job:run9:c');
  hold(db, 'github', 'pr.new', 'run9');
  hold(db, 'github', 'pr.new', 'job:run90:a'); // another run whose id starts the same
  assert.ok(Object.keys(stateOf(db).turns).length >= 3);
  assert.equal(release(db, 'github', 'run9'), true);
  assert.deepEqual(Object.keys(stateOf(db).turns), ['job:run90:a']);
});

test('two concurrent hold calls after a refusal give one trial', () => {
  const c = clock(), db = open(':memory:', { now: c.now });
  hold(db, 'github', 'pr.merge', 'x');
  settle(db, 'github', 'pr.merge', 'x', 'refused');
  c.at(stateOf(db).until - c.now() + 1);
  const a = hold(db, 'github', 'pr.merge', 'a'), b = hold(db, 'github', 'pr.merge', 'b');
  assert.equal(a, null);
  assert.equal(b?.kind, 'wait');
  assert.equal(stateOf(db).trial.run, 'a');
});

test('limiter tables hold no row older than the keep window', () => {
  const c = clock(), db = open(':memory:', { now: c.now });
  hold(db, 'github', 'pr.new', 'old'); hold(db, 'github', 'pr.new', 'old2');
  settle(db, 'github', 'pr.new', 'old', 'other', { cause: 'boom' });
  c.at(KEEP + 1);
  hold(db, 'github', 'pr.new', 'fresh');
  const cut = c.now() - KEEP;
  assert.ok(db.limitLogs({}).every(x => x.at >= cut));
  assert.equal(db.limitFaults({}).length, 0);
  assert.equal(db.limitLogs({ since: 0, service: 'github', event: 'turn' }).length, 1);
});

test('a row of each limiter table 31 days old is pruned and one 29 days old is kept', () => {
  const DAY = 24 * 3600 * 1000, c = clock(), db = open(':memory:', { now: c.now });
  assert.equal(KEEP, 30 * DAY);
  const now = c.now();
  for (const age of [31, 29]) {
    c.at(now - age * DAY - c.now());
    db.limitLog('github', 'pr.new', 'turn');
    db.limitFault('github', 'pr.new', `run${age}`, 'boom');
    db.limitAsk('github', 'pr.new', `ask${age}`, c.now());
  }
  c.at(now - c.now());
  assert.equal(db.limitPrune(now - KEEP), 3);
  assert.equal(db.limitLogs({}).length, 1);
  assert.deepEqual(db.limitFaults({}).map(x => x.run), ['run29']);
  assert.deepEqual(db.limitAsks('github', 'pr.new').map(x => x.run), ['ask29']);
});

test('the limiter tables are pruned by a hold while the limiter is off', () => {
  const DAY = 24 * 3600 * 1000, c = clock(), db = open(':memory:', { now: c.now });
  setEnabled(db, false, { by: 'the owner', why: 'test' });
  const now = c.now();
  c.at(-31 * DAY);
  db.limitLog('github', 'pr.new', 'turn');
  c.at(31 * DAY);
  assert.equal(db.limitLogs({}).length, 1);
  hold(db, 'github', 'pr.new', 'run1'); // off: goes at once, is counted, and prunes
  assert.equal(c.now(), now);
  assert.equal(db.limitLogs({}).length, 1); // only the new row
});
