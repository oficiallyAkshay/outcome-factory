// The mark that keeps a ticket on the engine machine has a kind and the versions it was set at; a runner or engine-data mark is
// tried again once per new version, a real Mac need stays, and GET /api/cells counts the kept tickets by kind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { HERE, remoteOf } from '../adapters/agent/remote.mjs';
import { placeRun, cellView } from '../src/place.mjs';
import { markHere, kindOfText, noteVersions, metaOf, keptHere } from '../adapters/agent/here.mjs';

const T = id => ({ id, source: 'test', job: 'build', repo: 'r', title: id, intent: 'open' });
const rig = () => { let t = 1000; const db = open(':memory:', { now: () => ++t }); return { db, remote: remoteOf({ cmd: ['x'], slots: 2, repos: ['r'] }) }; };
const place = ({ db, remote }, id) => placeRun(db, db.ticket(id), { remote, total: 3 });

test('a ticket marked because the runner refused its repository takes a cell after the runner has a new version, and is marked again at most once for each version', () => {
  const r = rig(), { db } = r;
  try {
    db.upsertTicket(T('T-1'));
    noteVersions(db, { engine: '1.0.0', runner: 'runner 1' });
    markHere(db, 'T-1', 'its job runner refused the step (repo must be one of alpha)', 'runner');
    assert.deepEqual([metaOf(db, 'T-1').kind, metaOf(db, 'T-1').runner, metaOf(db, 'T-1').engine], ['runner', 'runner 1', '1.0.0']);
    assert.equal(place(r, 'T-1'), 'local', 'same runner version: it stays here');
    assert.equal(place(r, 'T-1'), 'local');
    noteVersions(db, { runner: 'runner 2' });
    assert.equal(place(r, 'T-1'), 'remote', 'a new runner version: it is tried on the other machine once');
    assert.equal(db.kv(`${HERE}T-1`), null);
    markHere(db, 'T-1', 'its job runner refused the step (repo must be one of alpha)', 'runner'); // the same reason comes back
    assert.equal(metaOf(db, 'T-1').runner, 'runner 2');
    assert.equal(place(r, 'T-1'), 'local', 'marked again with the new version: no second try for it');
    assert.equal(place(r, 'T-1'), 'local');
    noteVersions(db, { runner: 'runner 3' });
    assert.equal(place(r, 'T-1'), 'remote', 'the next version is one more try');
  } finally { db.close(); }
});

test('a mark for the engine data is tried again after a new engine version, once', () => {
  const r = rig(), { db } = r;
  try {
    db.upsertTicket(T('T-1'));
    noteVersions(db, { engine: '1.0.0', runner: 'runner 1' });
    markHere(db, 'T-1', 'it needs the engine data of the 1Password sign-in');
    assert.equal(metaOf(db, 'T-1').kind, 'data');
    noteVersions(db, { runner: 'runner 2' });
    assert.equal(place(r, 'T-1'), 'local', 'a new runner does not end a data mark');
    noteVersions(db, { engine: '1.0.1' });
    assert.equal(place(r, 'T-1'), 'remote');
  } finally { db.close(); }
});

test('a ticket that needs a real Mac keeps its mark after an update; an old mark with only text gets its kind from the text', () => {
  const r = rig(), { db } = r;
  try {
    db.upsertTicket(T('T-mac')); db.upsertTicket(T('T-old')); db.upsertTicket(T('T-limit'));
    noteVersions(db, { engine: '1.0.0', runner: 'runner 1' });
    markHere(db, 'T-mac', 'it must open the Mac screen of the app');
    db.kv(`${HERE}T-old`, 'its job runner refused the step (usage)'); // a mark an older engine wrote: text only
    markHere(db, 'T-limit', 'its job there was stopped at the 60-minute limit of the step');
    assert.deepEqual([metaOf(db, 'T-mac').kind, metaOf(db, 'T-limit').kind, kindOfText(db.kv(`${HERE}T-old`))], ['mac', 'limit', 'runner']);
    noteVersions(db, { engine: '2.0.0', runner: 'runner 2' });
    assert.equal(place(r, 'T-mac'), 'local');
    assert.equal(place(r, 'T-limit'), 'local');
    assert.equal(place(r, 'T-old'), 'remote', 'the old runner mark is tried once after the update');
    assert.ok(db.kv(`${HERE}T-mac`), 'the Mac mark is still set');
    assert.equal(metaOf(db, 'T-mac').engine, '1.0.0');
  } finally { db.close(); }
});

test('GET /api/cells gives the open tickets kept here by kind', () => {
  const r = rig(), { db, remote } = r;
  try {
    for (const id of ['a', 'b', 'c', 'd']) db.upsertTicket(T(id));
    noteVersions(db, { engine: '1.0.0', runner: 'runner 1' });
    markHere(db, 'a', 'its job runner refused the step (x)'); markHere(db, 'b', 'its job runner refused the step (y)');
    markHere(db, 'c', 'it needs the sign-in of the engine'); markHere(db, 'd', 'it must open the Mac screen');
    assert.deepEqual(cellView(db, { remote, total: 3 }).keptHere, { runner: 2, data: 1, mac: 1, limit: 0, other: 0 });
    db.upsertTicket({ ...T('a'), intent: 'closed' });
    assert.equal(cellView(db, { remote, total: 3 }).keptHere.runner, 1, 'a finished ticket is not counted');
    assert.equal(keptHere(db).mac, 1);
  } finally { db.close(); }
});
