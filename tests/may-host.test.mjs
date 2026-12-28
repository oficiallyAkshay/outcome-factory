// mayHost: the one question a slot answers before it takes a step. It gives yes or one reason, from what the place has, the needs of
// the step, the lacked tries of the ticket, and the holds of a machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { mayHost, noHost, lackOn, mayTake, pinnedOf } from '../src/may-host.mjs';
import { placeRun, railwayFits } from '../src/place.mjs';
import { ENGINE, OTHER, RAILWAY, cellName, hashOf } from '../src/sheets.mjs';
import { inputsHash } from '../src/tries.mjs';

const clock = { t: 1_800_000_000_000 };
const mk = () => open(':memory:', { now: () => clock.t });
const far = { cmd: ['runner'], slots: 2, repos: ['alpha'], timeoutMin: 90, home: 'alpha', has: { here: ['browser', 'vault', 'rewrite', 'board', 'tool'], other: ['tool'], cells: [] } };
const sent = (db, machine, over = {}) => {
  const body = { os: 'linux', repos: ['alpha'], minutes: 90, browser: false, board: false, rewrite: false, vault: false, build: 'r1', ...over };
  db.sheetPut({ machine, hash: hashOf(body), body: JSON.stringify(body), sent: true });
  return hashOf(body);
};
const CELL = cellName('c1');
const run = (needs, over = {}) => ({ id: 'T-1#1', ticket: 'T-1', step: 'make', needs, inputs: 'text-1', ...over });
const ctx = (over = {}) => ({ remote: far, sheet: { far, repoKeys: ['alpha'], version: '1.0', runner: 'r1', cells: [], platform: 'darwin' }, ...over });

test('each need is yes or one reason on each machine kind', () => {
  const db = mk(); sent(db, OTHER); sent(db, CELL);
  const table = { none: [[], [true, true, true]], tool: [['tool'], [true, true, false]], browser: [['browser'], [true, false, false]], vault: [['vault'], [true, false, false]], rewrite: [['rewrite'], [true, false, false]], board: [['board'], [true, false, false]], 'one the places both lack': [['nothing-has-this'], [false, false, false]] };
  for (const [name, [needs, want]] of Object.entries(table)) {
    [ENGINE, OTHER, CELL].forEach((m, i) => {
      const got = mayHost(db, m, run(needs), ctx());
      assert.equal(got.ok, want[i], `${name} on ${m}: ${JSON.stringify(got)}`);
      if (!got.ok) assert.equal(typeof got.reason, 'string');
    });
  }
  assert.equal(mayHost(db, RAILWAY, run(['browser']), ctx()).ok, false, 'a Railway slot with no cell is a cell');
});

test('a hold of the machine refuses first', () => {
  const db = mk(); sent(db, OTHER);
  assert.deepEqual(mayHost(db, OTHER, run([]), ctx({ holds: m => (m === OTHER ? 'the other machine is over its load guard' : null) })), { ok: false, reason: 'the other machine is over its load guard' });
  assert.equal(mayHost(db, ENGINE, run([]), ctx({ holds: m => (m === OTHER ? 'down' : null) })).ok, true);
});

test('a lacked try refuses every cell with that sheet for the ticket, and stops when the sheet or the ticket text changes', () => {
  const db = mk(); const h = sent(db, CELL); sent(db, cellName('c2'));
  db.tryOpen({ run: 'T-1#1', step: 'make', ticket: 'T-1', machine: CELL, sheet: h, needs: [], inputs: 'text-1' });
  db.tryEnd(1, 'lacked', 'it needs the engine', 'ticket');
  const c = ctx();
  assert.equal(mayHost(db, CELL, run([], { id: 'T-1#2' }), c).ok, false, 'another run of the ticket is refused');
  assert.equal(mayHost(db, cellName('c2'), run([], { id: 'T-1#2' }), c).ok, false, 'another cell with the same sheet is refused');
  assert.equal(mayHost(db, CELL, run([], { inputs: 'text-2' }), c).ok, true, 'a changed ticket text counts it no more');
  assert.equal(mayHost(db, CELL, run([], { step: 'review' }), c).ok, true, 'another step is not refused');
  assert.equal(mayHost(db, ENGINE, run([]), c).ok, true, 'a machine with another sheet is not refused');
  sent(db, CELL, { build: 'r2' });
  assert.equal(mayHost(db, CELL, run([], { id: 'T-1#2' }), c).ok, true, 'a new sheet hash may be tried once');
});

test('a lack of reach run refuses that run only, and a cancelled, failed, restarted or finished try refuses nothing', () => {
  const db = mk(); const h = sent(db, CELL);
  const end = (ended, reach) => { const id = db.tryOpen({ run: 'T-1#1', step: 'make', ticket: 'T-1', machine: CELL, sheet: h, needs: [], inputs: 'text-1' }); db.tryEnd(id, ended, ended, reach); };
  end('cancelled'); end('failed'); end('restart'); end('done');
  assert.equal(lackOn(db, run([]), h), null);
  end('lacked', 'run');
  assert.ok(lackOn(db, run([]), h));
  assert.equal(lackOn(db, run([], { id: 'T-1#2' }), h), null);
});

test('a ticket whose needs no known machine has is held with the reason, and one every sheet lacked is held too', () => {
  const db = mk(); const ho = sent(db, OTHER), hc = sent(db, CELL, { build: 'r2' });
  const c = ctx();
  const held = noHost(db, run(['teleport']), c);
  assert.equal(held.held, true);
  assert.deepEqual(held.needs, ['teleport']);
  assert.match(held.reason, /teleport/);
  assert.equal(noHost(db, run(['browser']), c).held, false, 'one place has it');
  for (const [m, h] of [[OTHER, ho], [CELL, hc]]) { const id = db.tryOpen({ run: 'T-1#1', step: 'make', ticket: 'T-1', machine: m, sheet: h, needs: [], inputs: 'text-1' }); db.tryEnd(id, 'lacked', 'a lack', 'ticket'); }
  assert.equal(noHost(db, run([]), c).held, true);
  assert.equal(noHost(db, run([], { inputs: 'text-9' }), c).held, false);
});

test('the start pass asks the same question: a lack of the other Mac sends the ticket to the next slot kind', () => {
  const db = mk(); const ticket = { id: 'T-1', repo: 'alpha', job: 'build', title: 'a', body: 'plain work', labels: [] };
  const remote = { ...far, repos: ['alpha'], slots: 2 };
  assert.equal(mayTake(db, OTHER, ticket, remote), true);
  const h = sent(db, OTHER);
  const id = db.tryOpen({ run: 'T-1#1', step: 'make', ticket: 'T-1', machine: OTHER, sheet: h, needs: [], inputs: inputsHash(db, ticket) });
  db.tryEnd(id, 'lacked', 'it needs the engine', 'ticket');
  assert.equal(mayTake(db, OTHER, ticket, { ...remote }), false, 'a lack of the ticket refuses the other Mac');
  assert.equal(mayTake(db, OTHER, { ...ticket, body: 'plain work, now with an answer' }, remote), true, 'a changed ticket text counts it no more');
  assert.equal(railwayFits(db, ticket, remote, 60_000), true, 'a cell has another sheet and is not refused');
  assert.equal(typeof placeRun, 'function');
});

test('a refusal is kept once for each ticket, machine and reason, and its last time moves at most once an hour', () => {
  const db = mk(); const ticket = { id: 'T-1', repo: 'alpha', job: 'build', title: 'a', body: 'plain work', labels: [] };
  const remote = { ...far, repos: ['alpha'], slots: 2 };
  const h = sent(db, OTHER);
  const id = db.tryOpen({ run: 'T-1#1', step: 'make', ticket: 'T-1', machine: OTHER, sheet: h, needs: [], inputs: inputsHash(db, ticket) });
  db.tryEnd(id, 'lacked', 'it needs the engine', 'ticket');
  assert.equal(mayTake(db, OTHER, ticket, remote), false);
  const first = clock.t;
  clock.t += 600_000; sent(db, OTHER); assert.equal(mayTake(db, OTHER, ticket, remote), false);
  let rows = db.refusalRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].first, first); assert.equal(rows[0].last, first, 'ten minutes later: not moved');
  clock.t += 3_600_000; sent(db, OTHER); mayTake(db, OTHER, ticket, remote);
  rows = db.refusalRows();
  assert.equal(rows.length, 1); assert.equal(rows[0].last, clock.t); assert.equal(rows[0].first, first);
  assert.equal(mayTake(db, OTHER, { ...ticket, body: 'changed' }, remote), true, 'a changed ticket is no refusal');
});

test('pinnedOf reads the machine sheets once for all tickets', () => {
  const db = mk(); sent(db, OTHER);
  for (let i = 0; i < 50; i++) db.upsertTicket({ id: `T-${i}`, source: 's', title: 't', intent: 'open', job: 'build', repo: 'alpha', body: 'Goal.' });
  let reads = 0; const rows = db.sheetRows; db.sheetRows = () => { reads++; return rows(); };
  pinnedOf(db, far, { sheet: ctx().sheet });
  assert.ok(reads <= 6, `sheetRows read ${reads} times`);
});

test('the other Mac is offered what its own sheet reports, and a thing its check fails is named with the reason', () => {
  const db = mk();
  const things = [['signed-in-browser', 'browser'], ['board-data', 'board'], ['engine', 'engine'], ['desktop-app', 'app']];
  const f = { ...far, has: { here: ['signed-in-browser', 'board-data', 'engine', 'mac', 'desktop-app', 'long-run'], other: ['mac'], cells: [] } };
  const c = ctx({ remote: f });
  sent(db, OTHER, { os: 'mac', minutes: null, browser: true, board: true, engine: true, app: true });
  for (const [need] of [...things, ['long-run']]) assert.equal(mayHost(db, OTHER, run([need]), c).ok, true, `${need} offered when the sheet reports it`);
  assert.equal(noHost(db, run(['engine']), c).held, false);
  for (const [need, flag] of things) {
    sent(db, OTHER, { os: 'mac', minutes: null, browser: true, board: true, engine: true, app: true, [flag]: false, lacks: { [need]: 'the check failed' } });
    const got = mayHost(db, OTHER, run([need]), c);
    assert.equal(got.ok, false, need);
    assert.match(got.reason, new RegExp(`${need} \\(the check failed\\)`));
  }
  sent(db, OTHER, { os: 'mac', minutes: 90 });
  assert.match(mayHost(db, OTHER, run(['long-run']), c).reason, /long-run \(its check does not report it\)/);
});
