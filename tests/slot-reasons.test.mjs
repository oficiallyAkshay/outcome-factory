// One reason for each free slot and each waiting ticket: the route, the card and the command say the same.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { explainer, REASON_CODES } from '../src/router.mjs';
import { seats, cellView } from '../src/place.mjs';
import { whyView, whyText, checkUnexplained, SLOT_CODES } from '../src/slot-reasons.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';

const clock = { t: 1_800_000_000_000 };
const mk = () => open(':memory:', { now: () => clock.t });
const T = (id, over = {}) => ({ id, title: `Ticket ${id}`, source: 'test', job: 'build', repo: 'x', outcome: 'o1', ...over });
const far = remoteOf({ cmd: ['runner'], slots: 1, repos: ['x'] });
const L = layoutOf([{ id: 'x', key: 'repo', values: ['x'], slots: 3 }], 3, []);
const view = db => cellView(db, { remote: far, total: 3 });
const rig = db => {
  const seat = () => seats(db, { remote: far, total: 3 });
  const explain = explainer(db, L, { seat, remote: far });
  return { explain, seat, read: () => ({ view: view(db), heat: null }) };
};

test('a free slot and tickets held for different causes: one reason for the slot, one for each ticket, each code matching its cause', () => {
  const db = mk();
  db.upsertTicket(T('A-1', { repo: 'x' }));                          // ready, may run here or there
  db.upsertTicket(T('B-1', { blockers: ['A-1'] }));                  // held by a blocker
  db.upsertTicket(T('C-1'));                                         // its run failed on the other machine: this machine is next
  db.startRun({ id: 'C-1#1', ticket: 'C-1', job: 'build' });
  db.kvJson('failedat:C-1#1', [{ at: 'other', why: 'it needs gpu' }]);
  db.setStep('C-1#1', 'build/make', 'waiting', { kind: 'transient', remote: true, error: 'x', retryAt: clock.t - 1, until: { kind: 'time', at: clock.t - 1 } });
  db.moveRun('C-1#1', ['running'], 'waiting');
  const { explain } = rig(db), got = whyView(db, { view: view(db), explain: explain.explain, remote: far });
  const by = Object.fromEntries(got.waiting.map(w => [w.ticket, w]));
  assert.equal(by['B-1'].code, 'blocked');
  assert.equal(by['C-1'].code, 'line');
  assert.match(by['C-1'].why, /on this machine/);
  assert.ok(got.free.some(f => f.kind === 'local' && f.code === 'starts-next' && f.ticket === 'C-1'));
  assert.ok(['line'].includes(by['A-1'].code), by['A-1'].code);
  for (const w of got.waiting) { assert.ok(REASON_CODES.includes(w.code), w.code); assert.ok(w.why); }
  for (const f of got.free) { assert.ok(SLOT_CODES.includes(f.code), f.code); assert.ok(f.why); }
  assert.ok(got.free.length > 0);
  assert.ok(got.free.some(f => f.code === 'starts-next' && f.ticket === 'A-1'));
});

test('a free slot the rule gives a ready ticket never reads no-ready-ticket, the ticket never reads slots-full, and this machine waits for a run that failed elsewhere', () => {
  const db = mk();
  db.upsertTicket(T('A-1', { labels: ['needs:signed-in-browser'] })); // a need places nothing
  const { explain } = rig(db), got = whyView(db, { view: cellView(db, { remote: far, total: 2 }), explain: explain.explain, remote: far }); // one local slot, one remote slot
  assert.notEqual(got.waiting[0].code, 'slots-full');
  for (const f of got.free) assert.notEqual(f.code, 'no-ready-ticket');
  const local = got.free.filter(f => f.kind === 'local'), other = got.free.filter(f => f.kind === 'remote');
  assert.ok(other.some(f => f.code === 'starts-next' && f.ticket === 'A-1'), 'the other machine comes first');
  assert.ok(local.every(f => f.code === 'none-may-run-here'), 'this machine takes only a run that failed on the other places');
  assert.equal(local[0].why, 'Free: No this-mac-only tickets waiting');
  assert.ok(local[0].counts);
});

test('with no ready ticket each free slot reads no-ready-ticket, and with no free slot free is empty', () => {
  const db = mk();
  const { explain } = rig(db), got = whyView(db, { view: view(db), explain: explain.explain, remote: far });
  assert.ok(got.free.length > 0 && got.free.every(f => f.code === 'no-ready-ticket'));
  const full = { ...view(db), local: [{ run: 'r' }, { run: 'r' }], remote: [{ run: 'r' }] };
  assert.deepEqual(whyView(db, { view: full, explain: explain.explain, remote: far }).free, []);
});

test('the route, the card and the command give one text, and free entries equal count less busy', () => {
  const db = mk();
  db.upsertTicket(T('A-1')); db.upsertTicket(T('B-1', { blockers: ['A-1'] }));
  const { explain, read } = rig(db);
  const got = whyView(db, { view: view(db), explain: explain.explain, remote: far });
  for (const w of got.waiting) assert.equal(explain(db.ticket(w.ticket)), w.why, 'the card says what the route says');
  assert.match(whyText(got), /waiting B-1: blocked: /);
  const v = view(db), count = { local: v["local"].length, remote: v.remote.length };
  for (const k of ['local', 'remote']) assert.equal(got.free.filter(f => f.kind === k).length, count[k] - v[k].filter(x => x !== null).length);
  assert.equal(checkUnexplained(db, { read, explain: explain.explain, remote: far }), 0);
  assert.equal(checkUnexplained(open(':memory:'), { read: () => ({ view: view(db), heat: null }), explain: explain.explain, remote: far, all: [] }) >= 1, true, 'no open ticket reads 1 or more');
});

// A stream that is off starts nothing: every ready ticket in it reads stream-off, whatever its stage, and no free slot names it.
const sendBack = (db, id) => { db.startRun({ id: `${id}#1`, ticket: id, job: 'build' }); db.moveRun(`${id}#1`, ['running'], 'waiting'); };
const offRig = (db, mode) => {
  const Loff = layoutOf([{ id: 'x', key: 'repo', values: ['x'], slots: 3, mode }, { id: 'rest', catchAll: true, slots: 1 }], 3, []);
  const seat = () => seats(db, { remote: far, total: 3 });
  return explainer(db, Loff, { seat, remote: far });
};

test('with its stream off a ready ticket and a ticket sent back to a step read stream-off, and a free slot names neither', () => {
  const db = mk();
  db.upsertTicket(T('A-1'));
  db.upsertTicket(T('B-1'));
  sendBack(db, 'B-1');
  assert.equal(db.ticket('B-1').stage, 'waiting');
  const explain = offRig(db, 'off'), got = whyView(db, { view: view(db), explain: explain.explain, remote: far });
  for (const id of ['A-1', 'B-1']) assert.equal(explain.explain(db.ticket(id)).code, 'stream-off', id);
  assert.ok(!got.free.some(f => f.code === 'starts-next'), JSON.stringify(got.free));
});

test('with the stream live again the same ticket is named as next', () => {
  const db = mk();
  db.upsertTicket(T('A-1'));
  const explain = offRig(db, 'live'), got = whyView(db, { view: view(db), explain: explain.explain, remote: far });
  assert.ok(got.free.some(f => f.code === 'starts-next' && f.ticket === 'A-1'));
});

test('a ticket held by a failed launch reads launch-fault with the fault named, never slots-full, and the unexplained check reads 0', () => {
  const db = mk();
  for (const id of ['A-1', 'A-2']) {
    db.upsertTicket(T(id));
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
    db.setStep(`${id}#1`, 'build/make', 'waiting', { kind: 'transient', error: 'the other machine took no job, so it runs here: [cell] unknown argument --flag-x', retryAt: clock.t - 1000, until: { kind: 'time', at: clock.t - 1000 } });
    db.moveRun(`${id}#1`, ['running'], 'waiting');
  }
  const { explain, read } = rig(db);
  for (const id of ['A-1', 'A-2']) {
    const r = explain.explain(db.ticket(id));
    assert.equal(r.code, 'launch-fault');
    assert.match(r.text, /could not start on the other machine.*unknown argument --flag-x/);
  }
  assert.ok(REASON_CODES.includes('launch-fault'));
  const got = whyView(db, { view: view(db), explain: explain.explain, remote: far });
  assert.ok(got.waiting.every(w => w.code === 'launch-fault'));
  assert.ok(got.free.length > 0);
  assert.equal(checkUnexplained(db, { read, explain: explain.explain, remote: far }), 0);
});
