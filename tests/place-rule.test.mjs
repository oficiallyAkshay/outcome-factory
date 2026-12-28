// One rule places each run (adapters/agent/cells.mjs placesLeft, src/place.mjs seats): the first place, in the order the other
// machine, a Railway cell, this machine, that has a free slot and that this run has not failed on. This machine takes a run only after
// that run failed on both other places. A failure moves the run on and pins nothing; a run that failed on every place ends with one alarm.
// The names are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { placeRun, seats, roomHere, takeCell } from '../src/place.mjs';
import { farLost, moveOn, failedAt, placesLeft, mayHere, FAILED_AT } from '../adapters/agent/cells.mjs';
import { PLACE, remoteOf } from '../adapters/agent/remote.mjs';
import { CELL } from '../src/burst.mjs';
import { dropOldMarks, checkOldMarks } from '../src/old-marks.mjs';

const remote = remoteOf({ cmd: ['x'], slots: 1, repos: ['desk'] }), total = 3; // 1 slot on the other machine, 2 on this one
const book = { id: 'build', steps: [{ id: 'make', kind: 'agent' }] };
function world({ cells = 1 } = {}) {
  let t = 1_800_000_000_000;
  const db = open(':memory:', { now: () => ++t });
  for (let i = 1; i <= cells; i++) db.kvJson(`${CELL}c${i}`, { id: `c${i}`, state: 'up', url: `http://c${i}.invalid`, run: null, ref: 'abc' });
  const run = (id, at = null) => {
    db.upsertTicket({ id, source: 'test', job: 'build', intent: 'open', title: id, repo: 'desk' });
    const r = `${id}#1`;
    assert.ok(db.startRun({ id: r, ticket: id, job: 'build', lane: 'main', ttl: 600_000, runbook: book }));
    if (at === 'remote') db.kv(`${PLACE}${r}`, 'remote');
    if (at === 'burst') assert.ok(takeCell(db, r));
    return r;
  };
  const refused = r => farLost(db, r, Object.assign(new Error('no branch'), { remoteDown: true, reason: 'no branch', refused: 'no branch' }), 300, { remote });
  return { db, run, refused, ticket: id => db.ticket(id) };
}

test('a refused run goes to the next place at once and is not pinned: no stay or bound mark, and the ticket\'s next run starts from the first place', () => {
  const w = world();
  const r = w.run('T-1', 'remote');
  const e = w.refused(r);
  assert.equal(e.kind, 'transient');
  assert.ok(e.retryAt && e.lacks, 'no try is charged');
  assert.deepEqual(failedAt(w.db, r).map(f => f.at), ['other']);
  assert.equal(w.db.kv(`stayswhy:${r}`), null);
  assert.equal(w.db.kv(`boundhere:${r}`), null);
  assert.equal(placeRun(w.db, w.ticket('T-1'), { remote, total, run: r }), 'burst', 'the run goes to a Railway cell, not to this machine');
  assert.match(seats(w.db, { remote, total }).why(w.ticket('T-1'), r), /^waits for a free slot on a Railway cell: the other machine could not run it \(its job was refused: no branch\)$/);
  w.db.moveRun(r, ['running'], 'failed');
  assert.equal(placeRun(w.db, w.ticket('T-1'), { remote, total }), 'remote', 'a new run of the ticket goes to the other machine again');
  w.run('T-9'); // a pass counts the cells and drops the marks of a run that ended
  seats(w.db, { remote, total });
  assert.equal(w.db.kv(`${FAILED_AT}${r}`), null, 'the record dies with the run');
});

test('with the other machine and the cells full and this machine free, a run that failed nowhere waits and does not take this machine', () => {
  const w = world();
  w.run('A', 'remote'); w.run('B', 'burst');
  const r = w.run('T-1');
  assert.equal(placeRun(w.db, w.ticket('T-1'), { remote, total }), null, 'a new pick waits');
  assert.equal(placeRun(w.db, w.ticket('T-1'), { remote, total, run: r }), null, 'a run placed again waits');
  assert.equal(roomHere(w.db, w.db.run(r), { remote, total }), false, 'it goes on in no local cell');
  const s = seats(w.db, { remote, total });
  assert.deepEqual(s.places(w.ticket('T-1'), r), ['the other machine', 'a Railway cell']);
  assert.equal(s.takes(w.ticket('T-1'), r), false);
});

test('a run that failed on both other places starts on this machine', () => {
  const w = world();
  const r = w.run('T-1', 'remote');
  w.refused(r);
  w.db.kv(`${PLACE}${r}`, `burst:c1`);
  const e = moveOn(w.db, r, 'it needs signed-in-browser', remote);
  assert.equal(e.kind, 'transient');
  assert.deepEqual(failedAt(w.db, r).map(f => f.at), ['other', 'cells']);
  assert.equal(placeRun(w.db, w.ticket('T-1'), { remote, total, run: r }), 'local');
  assert.equal(roomHere(w.db, w.db.run(r), { remote, total }), true);
  w.db.moveRun(r, ['running'], 'done');
  assert.equal(placeRun(w.db, w.ticket('T-1'), { remote, total }), 'remote', 'the ticket keeps nothing: a new run starts at the first place');
});

test('with no other place in the settings a new run goes to this machine', () => {
  const w = world({ cells: 0 }), none = remoteOf({ cmd: ['x'], slots: 0, repos: [] });
  w.run('A');
  assert.equal(placeRun(w.db, w.ticket('A'), { remote: none, total }), 'local');
});

test('a run that failed on every place ends as a failed step does, with one alarm that names the run and the last reason', () => {
  const w = world();
  const r = w.run('T-1', 'remote');
  w.refused(r);
  w.db.kv(`${PLACE}${r}`, 'burst:c1');
  moveOn(w.db, r, 'it needs signed-in-browser', remote);
  const e = moveOn(w.db, r, 'it needs desktop-app', remote);
  assert.equal(e.kind, 'fatal');
  assert.match(e.message, /every place.*this machine: it needs desktop-app/);
  const alarms = w.db.alarms().filter(a => a.key.startsWith('placefail:'));
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].ticket, 'T-1');
  assert.match(alarms[0].text, new RegExp(`${r.replace('#', '#')}.*it needs desktop-app`));
  assert.equal(placeRun(w.db, w.ticket('T-1'), { remote, total, run: r }), 'local', 'its retry goes on here, the last place');
});

test('after start, a board that holds each old row holds none, and every run is placeable', () => {
  const w = world();
  const a = w.run('A'), b = w.run('B');
  w.db.kv(`stayswhy:${a}`, 'it stays on this machine'); w.db.kv(`cell:moved:${a}`, '1');
  w.db.kv(`boundhere:${b}`, '1'); w.db.kv(`stayswhy:${b}`, 'its job was refused: x');
  w.db.kvJson('need:A', { needs: ['signed-in-browser'], why: 'x', step: null, at: 1, text: 'x', answers: 0 });
  w.db.kvJson('needlog:A', [{ at: 1, needs: ['signed-in-browser'] }]);
  w.db.kvJson('no-ability:repo:ghost', ['A']); w.db.kvJson('noability-asked:A', { n: 1 });
  w.db.alarm({ key: 'no-ability:repo:ghost', ticket: null, text: 'A waits for repo:ghost, which no machine has.' });
  assert.ok(dropOldMarks(w.db) >= 8);
  assert.deepEqual(w.db.alarms().filter(x => x.key.startsWith('no-ability:')), [], 'the alarm of an old wait ends with it');
  for (const p of ['stayswhy:', 'boundhere:', 'need:', 'needlog:', 'no-ability:', 'noability-asked:', 'cell:moved:']) assert.deepEqual(w.db.kvKeys(p), [], p);
  assert.equal(dropOldMarks(w.db), 0, 'a second start finds none');
  assert.equal(checkOldMarks(w.db) - (w.db.triesFrom(0).length ? 0 : 1), 0, 'the check counts no old row');
  const s = seats(w.db, { remote, total });
  assert.deepEqual([s(w.ticket('A'), false, 0, a), s(w.ticket('B'), false, 0, b)], ['remote', 'burst']);
});

// Live: a run failed on the other machine, a Railway cell and this machine, waited for its retry, and then no place took it: no place
// was left, so it waited on "" for ever. A run whose retry came goes on at the last place, this machine.
function failedEverywhere(w) {
  const r = w.run('T-1', 'remote');
  w.refused(r);
  w.db.kv(`${PLACE}${r}`, 'burst:c1');
  moveOn(w.db, r, 'it needs signed-in-browser', remote);
  w.db.kv(`${PLACE}${r}`, null);
  const e = moveOn(w.db, r, 'it needs desktop-app', remote); // this machine, the last place
  assert.equal(e.kind, 'fatal');
  assert.deepEqual(failedAt(w.db, r).map(f => f.at), ['other', 'cells', 'here']);
  return r;
}

test('a run that failed on every place goes on on this machine once its retry is due, and every reader of the rule agrees', () => {
  const w = world();
  const r = failedEverywhere(w);
  w.db.moveRun(r, ['running'], 'waiting');
  assert.equal(mayHere(w.db, r, remote), true);
  assert.deepEqual(placesLeft(w.db, r, remote), ['here']);
  const t = w.ticket('T-1'), s = seats(w.db, { remote, total });
  assert.deepEqual(s.places(t, r), ['this machine']);
  assert.equal(s.only(t, 0, r), true);
  assert.equal(s.takes(t, r), true);
  assert.equal(s.far(t, 0, r), false);
  assert.equal(s.railway(t, 0, r), false);
  assert.equal(roomHere(w.db, w.db.run(r), { remote, total }), true, 'a local slot is free');
  assert.deepEqual(s.could(t, false, 0, r), ['local']);
  assert.equal(placeRun(w.db, t, { remote, total, run: r }), 'local');
  const why = s.why(t, r);
  assert.match(why, /^waits for a free slot on this machine: this machine could not run it \(it needs desktop-app\)$/);
});

test('a run that went on here after failing everywhere and fails again ends as a failed run with its alarm, and does not loop', () => {
  const w = world();
  const r = failedEverywhere(w);
  for (let i = 0; i < 3; i++) {
    w.db.moveRun(r, [w.db.run(r).state], 'waiting');
    assert.deepEqual(placesLeft(w.db, r, remote), ['here'], `try ${i}: it goes on here`);
    const e = moveOn(w.db, r, `again ${i}`, remote);
    assert.equal(e.kind, 'fatal', 'moveOn still sees no place left');
    assert.match(e.message, /every place.*this machine: again/);
  }
  w.db.moveRun(r, [w.db.run(r).state], 'failed');
  assert.equal(w.db.run(r).state, 'failed');
  const alarms = w.db.alarms().filter(a => a.key === `placefail:${r}`);
  assert.equal(alarms.length, 1, 'one alarm for the run');
  assert.match(alarms[0].text, /again 2/);
});
