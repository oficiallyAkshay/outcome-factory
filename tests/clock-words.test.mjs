// The one clock text a person reads (src/time.mjs): the machine's own time zone, 12-hour, with the day when it is not today. And what a
// card says of a wait that ended because the thing it waited for is gone (src/moot.mjs, src/router.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { clock, sameClock } from '../src/time.mjs';
import { faultOf } from '../src/stage.mjs';
import { cleanCause } from '../src/alarm-classes.mjs';
import { normalize } from '../src/proof-print.mjs';
import { time, question } from '../src/until.mjs';
import { mootCheck, HOUR } from '../src/moot.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';

const NOW = Date.UTC(2026, 11, 28, 9, 0);

test('a clock text is in the zone asked for, 12-hour, with the day only when it is not today', () => {
  const at = Date.UTC(2026, 11, 28, 6, 44);
  assert.equal(clock(at, { now: NOW, zone: 'Asia/Kolkata' }), '12:14 PM');
  assert.equal(clock(at, { now: NOW, zone: 'America/New_York' }), '1:44 AM');
  assert.equal(clock(at, { now: NOW, zone: 'Asia/Kolkata', day: true }), '12:14 PM on 28 Dec');
  assert.equal(clock(at + 24 * HOUR, { now: NOW, zone: 'Asia/Kolkata' }), '12:14 PM on 29 Dec');
  assert.equal(clock(Date.UTC(2027, 0, 1, 6, 44), { now: NOW, zone: 'Asia/Kolkata' }), '12:14 PM on 1 Jan 2027');
  // The day is the zone's day: 20:00 UTC is already the next day in Kolkata.
  assert.equal(clock(Date.UTC(2026, 11, 28, 20, 0), { now: NOW, zone: 'Asia/Kolkata' }), '1:30 AM on 29 Dec');
});

test('with no zone named, a clock text is in the machine\'s own zone', () => {
  const was = process.env.TZ, at = Date.UTC(2026, 11, 28, 6, 44);
  try {
    process.env.TZ = 'Asia/Kolkata';
    assert.equal(clock(at, { now: NOW }), '12:14 PM');
    process.env.TZ = 'UTC';
    assert.equal(clock(at, { now: NOW }), '6:44 AM');
  } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; }
});

test('the same fault reads the same whatever time its words carry', () => {
  const words = t => `New pull requests go out one at a time: the next try is at ${t}.`;
  const am = words('11:59 AM'), pm = words('12:14 PM'), later = words('1:05 AM on 3 Jan 2027');
  assert.equal(faultOf(am), faultOf(pm));
  assert.equal(faultOf(am), faultOf(later));
  assert.equal(sameClock(am), sameClock(later));
  assert.equal(cleanCause(`wait until ${am}`), cleanCause(`wait until ${later}`));
  assert.equal(normalize(`looks again at ${am}`), normalize(`looks again at ${later}`));
});

// A run that waits at a code step on one typed thing, which the check then finds gone.
async function card(thing, readers = {}, until = null) {
  let now = NOW;
  const db = open(':memory:', { now: () => now });
  db.upsertTicket({ id: 'W-1', source: 'local', title: 'Land the change', job: 'build', intent: 'open', repo: 'app' });
  db.upsertTicket({ id: 'B-1', source: 'local', title: 'Another ticket', job: 'build', intent: 'closed', repo: 'app' });
  db.startRun({ id: 'W-1#1', ticket: 'W-1', job: 'build', lane: 'x', ttl: 60_000, runbook: { id: 'build', steps: [{ id: 'landed', kind: 'code', run: 'landed' }] } });
  db.setPr('W-1#1', 7); // the run is past its build: its change is pushed and waits to land
  db.setStep('W-1#1', 'build/landed', 'waiting', { thing, until: until ?? time(now + 9 * HOUR) });
  db.moveRun('W-1#1', ['running'], 'waiting');
  assert.equal((await mootCheck(db, { readers })).ended.length, 1);
  now += 60_000;
  return explainer(db, layoutOf([{ id: 'm', catchAll: true, slots: 1 }]))(db.ticket('W-1'));
}
const pull = { type: 'pull-request', repo: 'app', number: 7 };

test('a wait whose pull request is gone says what happened, and never names it by number', async () => {
  const said = [];
  for (const state of ['merged', 'closed', 'missing']) said.push(await card(pull, { pr: async () => state }));
  assert.deepEqual(said, [
    'pull request merged, waiting for the engine to finish it',
    'pull request closed without a merge, waiting for the engine to go on',
    'the pull request it waited for does not exist, waiting for the engine to go on',
  ]);
  // The web app reads "pull request <number>" as a merge still under way.
  for (const text of said) assert.doesNotMatch(text, /\bpull request \d+\b/i);
});

test('each other thing a wait can lose is said in the words of why it is gone', async () => {
  assert.equal(await card({ type: 'ticket', id: 'B-1' }), 'B-1 is done, waiting for the engine to go on');
  assert.equal(await card({ type: 'question', ticket: 'B-1', round: 1, repo: 'app' }, {}, question('B-1', 1)), 'B-1 is done, so its card shows no question, waiting for the engine to go on');
  assert.equal(await card({ type: 'process', machine: 'm', job: 'J-1' }, { machine: 'm' }), 'job J-1 is not in the database, waiting for the engine to go on');
  assert.equal(await card({ type: 'release', tool: 'tidy-tool', repo: 'app' }, { release: async () => false }), 'the release of tidy-tool cannot come: its tool is off the updater list, waiting for the engine to go on');
});
