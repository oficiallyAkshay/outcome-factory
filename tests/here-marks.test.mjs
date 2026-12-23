// The mark that keeps a ticket on the engine machine has a kind and the versions it was set at; a runner or engine-data mark is
// tried again once per new version, a real Mac need stays, and GET /api/cells counts the kept tickets by kind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { HERE, remoteOf } from '../adapters/agent/remote.mjs';
import { placeRun, cellView } from '../src/place.mjs';
import { markHere, kindOfText, noteVersions, metaOf, keptHere, pinnedHere } from '../adapters/agent/here.mjs';

const T = id => ({ id, source: 'test', job: 'build', repo: 'r', title: id, intent: 'open' });
const rig = () => { let t = 1000; const db = open(':memory:', { now: () => ++t }); return { db, remote: remoteOf({ cmd: ['x'], slots: 2, repos: ['r'] }) }; };
const place = ({ db, remote }, id) => placeRun(db, db.ticket(id), { remote, total: 6 });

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
    markHere(db, 'T-1', 'it needs the engine files of the state folder');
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
    assert.equal(place(r, 'T-limit'), 'remote', 'a time limit goes with a new runner, which may take longer steps');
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
    markHere(db, 'c', 'it needs the engine files of the state folder'); markHere(db, 'd', 'it must open the Mac screen');
    assert.deepEqual(cellView(db, { remote, total: 3 }).keptHere, { runner: 2, data: 1, tool: 0, signin: 0, mac: 1, limit: 0, other: 0 });
    db.upsertTicket({ ...T('a'), intent: 'closed' });
    assert.equal(cellView(db, { remote, total: 3 }).keptHere.runner, 1, 'a finished ticket is not counted');
    assert.equal(keptHere(db).mac, 1);
  } finally { db.close(); }
});

const DAY = 86_400_000;
const later = (db, ms) => { const was = db.now; db.now = () => was() + ms; };

test('a repository added to the runner map takes a runner pin away, once', () => {
  const r = rig(), { db } = r;
  try {
    db.upsertTicket(T('T-1'));
    noteVersions(db, { engine: '1', runner: 'r1', repos: ['alpha'] });
    markHere(db, 'T-1', 'its job runner refused the step (repo must be one of alpha)', 'runner');
    assert.equal(place(r, 'T-1'), 'local');
    noteVersions(db, { repos: ['alpha', 'r'] });
    assert.equal(place(r, 'T-1'), 'remote');
  } finally { db.close(); }
});

test('a tool, skill or sign-in added to the cells takes a pin for it away; another kind of pin stays', () => {
  const r = rig(), { db } = r;
  try {
    db.upsertTicket(T('T-1')); db.upsertTicket(T('T-2'));
    noteVersions(db, { engine: '1', runner: 'r1', has: ['tool:git'] });
    markHere(db, 'T-1', 'it needs the sign-in "vault-a"');
    markHere(db, 'T-2', 'it needs the tool `ffmpeg`');
    assert.deepEqual([metaOf(db, 'T-1').kind, metaOf(db, 'T-1').thing, metaOf(db, 'T-2').kind, metaOf(db, 'T-2').thing], ['signin', 'vault-a', 'tool', 'ffmpeg']);
    assert.equal(place(r, 'T-1'), 'local');
    noteVersions(db, { has: ['tool:git', 'signin:vault-a'] });
    assert.equal(place(r, 'T-1'), 'remote');
    assert.equal(db.kv(`${HERE}T-2`), null, 'the cells changed, so the tool pin is tried once too');
  } finally { db.close(); }
});

test('a new step, a changed ticket text and an owner answer each take a pin away', () => {
  const r = rig(), { db } = r;
  try {
    for (const id of ['s', 't', 'a']) db.upsertTicket(T(id));
    noteVersions(db, { engine: '1', runner: 'r1' });
    db.startRun({ id: 'run-s', ticket: 's', job: 'build' });
    db.setStep('run-s', 'build', 'running');
    markHere(db, 's', 'it needs the engine files', 'data');
    assert.equal(metaOf(db, 's').step, 'build', 'the step it lacked is stored');
    markHere(db, 't', 'it needs the engine files', 'data');
    markHere(db, 'a', 'it needs the engine files', 'data');
    assert.equal(place(r, 's'), 'local', 'the same step: it stays');
    db.setStep('run-s', 'check', 'running');
    assert.equal(place(r, 's'), 'remote', 'a new step');
    assert.equal(place(r, 't'), 'local');
    db.upsertTicket({ ...T('t'), body: 'a changed text' });
    assert.equal(place(r, 't'), 'remote', 'a changed ticket text');
    assert.equal(place(r, 'a'), 'local');
    db.addEntry({ ticket: 'a', kind: 'answer', round: 1, body: { text: 'yes' } });
    assert.equal(place(r, 'a'), 'remote', 'an owner answer');
  } finally { db.close(); }
});

test('a day passing takes a pin away once; the same cause marked again at the same versions is not tried a third time', () => {
  const r = rig(), { db } = r;
  try {
    db.upsertTicket(T('T-1'));
    noteVersions(db, { engine: '1', runner: 'r1' });
    markHere(db, 'T-1', 'it needs the engine files', 'data', { step: 'build' });
    assert.equal(place(r, 'T-1'), 'local', 'less than a day');
    later(db, DAY + 5);
    assert.equal(place(r, 'T-1'), 'remote', 'a day passed: one try');
    markHere(db, 'T-1', 'it needs the engine files', 'data', { step: 'build' }); // the same cause again, same versions
    later(db, 3 * DAY);
    assert.equal(place(r, 'T-1'), 'local', 'refused twice at the same versions: no third try');
    noteVersions(db, { engine: '2' });
    assert.equal(place(r, 'T-1'), 'local', 'a new engine version alone is not the next try for the same cause');
    db.addEntry({ ticket: 'T-1', kind: 'answer', round: 1, body: { text: 'yes' } });
    assert.equal(place(r, 'T-1'), 'remote', 'an owner answer can cure it');
  } finally { db.close(); }
});

const SIGNIN = 'its step needs the sign-in "vault-a", which this machine lacks';

test('a mark of kind signin is lifted by one new engine version, is marked again, and stays through the next three versions', () => {
  const r = rig(), { db } = r;
  try {
    db.upsertTicket(T('T-1'));
    noteVersions(db, { engine: '1.0.0', runner: 'runner 1' });
    markHere(db, 'T-1', SIGNIN);
    assert.equal(metaOf(db, 'T-1').kind, 'signin');
    noteVersions(db, { engine: '1.0.1' });
    assert.equal(place(r, 'T-1'), 'remote', 'one new engine version lifts it once');
    markHere(db, 'T-1', SIGNIN);
    for (const v of ['1.0.2', '1.0.3', '1.0.4']) {
      noteVersions(db, { engine: v });
      assert.equal(place(r, 'T-1'), 'local', `engine ${v}: the same cause stays`);
    }
    noteVersions(db, { runner: 'runner 2' });
    assert.equal(place(r, 'T-1'), 'local', 'a new runner version stays too');
  } finally { db.close(); }
});

test('a sign-in added to the cells lifts a repeated mark again', () => {
  const r = rig(), { db } = r;
  try {
    db.upsertTicket(T('T-1'));
    noteVersions(db, { engine: '1.0.0', runner: 'runner 1', has: ['tool:git'] });
    markHere(db, 'T-1', SIGNIN);
    noteVersions(db, { engine: '1.0.1' });
    assert.equal(place(r, 'T-1'), 'remote');
    markHere(db, 'T-1', SIGNIN);
    noteVersions(db, { engine: '1.0.2' });
    assert.equal(place(r, 'T-1'), 'local');
    noteVersions(db, { has: ['tool:git', 'signin:vault-a'] });
    assert.equal(place(r, 'T-1'), 'remote', 'what the cells have changed: one more try');
    markHere(db, 'T-1', SIGNIN);
    assert.equal(JSON.parse(db.kv('heretry:T-1')).n, 1, 'a cure starts the count again');
  } finally { db.close(); }
});

test('two marks whose sentences differ and whose lacked thing is the same count as one cause', () => {
  const r = rig(), { db } = r;
  try {
    db.upsertTicket(T('T-1'));
    noteVersions(db, { engine: '1.0.0' });
    markHere(db, 'T-1', 'the other machine lacks the sign-in "Vault-A" for this step');
    markHere(db, 'T-1', 'no way to read the page: the sign-in " vault-a " is only on the engine machine');
    assert.equal(JSON.parse(db.kv('heretry:T-1')).n, 2);
    markHere(db, 'T-1', 'it needs the sign-in "vault-b"');
    assert.equal(JSON.parse(db.kv('heretry:T-1')).n, 1, 'another thing is another cause');
  } finally { db.close(); }
});

test('only the step that needs a real Mac stays on one: the next step of the ticket may take a cell', () => {
  const r = rig(), { db } = r;
  try {
    db.upsertTicket(T('T-1'));
    noteVersions(db, { engine: '1', runner: 'r1' });
    db.startRun({ id: 'run-1', ticket: 'T-1', job: 'build' });
    db.setStep('run-1', 'show', 'running');
    markHere(db, 'T-1', 'it must open the Mac screen of the app', 'mac');
    assert.equal(metaOf(db, 'T-1').step, 'show');
    assert.equal(place(r, 'T-1'), 'local');
    later(db, 5 * DAY);
    noteVersions(db, { engine: '2', runner: 'r2' });
    assert.equal(place(r, 'T-1'), 'local', 'no version and no day takes a Mac pin away: never a guess');
    db.setStep('run-1', 'merge', 'running');
    assert.equal(place(r, 'T-1'), 'remote', 'the next step needs no Mac: it takes a cell');
  } finally { db.close(); }
});

test('GET /api/cells lists the pinned tickets by kind with the thing each one lacks', () => {
  const r = rig(), { db, remote } = r;
  try {
    db.upsertTicket(T('a')); db.upsertTicket(T('b'));
    noteVersions(db, { engine: '1', runner: 'r1' });
    markHere(db, 'a', 'its job runner refused the step (x)', 'runner');
    markHere(db, 'b', 'it needs the tool `ffmpeg`', 'tool', { step: 'build' });
    const v = cellView(db, { remote, total: 3 }).pinned;
    assert.deepEqual(v.runner.map(x => [x.ticket, x.lacks]), [['a', 'r']]);
    assert.deepEqual(v.tool.map(x => [x.ticket, x.lacks, x.step]), [['b', 'ffmpeg', 'build']]);
    assert.deepEqual(pinnedHere(db).mac, []);
  } finally { db.close(); }
});
