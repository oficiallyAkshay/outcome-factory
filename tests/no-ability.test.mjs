// A ticket with an open pull request never waits in silence for an ability no machine has (src/no-ability.mjs). The names are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { needsOf, mayRun, recordNeed } from '../src/needs.mjs';
import { unknownOf, meetUnknown, HOLD_ON } from '../src/no-ability.mjs';
import { MERGE_WAIT } from '../src/landing.mjs';
import { placeRun } from '../src/place.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';

const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['r'] });
const board = () => { let t = 1000; return open(':memory:', { now: () => ++t }); };
const ticket = (db, id, pull = 7) => {
  db.upsertTicket({ id, source: 'local', title: id, job: 'build', repo: 'r', intent: 'open', labels: [], blockers: [] });
  assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'main', ttl: 600_000, runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'x.md' }] } }));
  if (pull) db.setPr(`${id}#1`, pull);
  return db.ticket(id);
};

test('a wait for an unknown ability, then a failed check: the ticket is placed and its agent starts', () => {
  const db = board(), t = ticket(db, 'T-1');
  recordNeed(db, 'T-1', ['ghost-ability'], { why: 'it reads the screen', step: 'build/make' });
  assert.deepEqual(needsOf(db, t, remote), [], 'a name no machine has holds no ticket that has an open pull request');
  assert.equal(mayRun(db, t, remote, 'here'), true);
  assert.notEqual(placeRun(db, t, { remote, total: 4 }), null, 'the agent is started at the next look');
});

test('the same record on a ticket with no pull request keeps waiting, as before', () => {
  const db = board(), t = ticket(db, 'T-2', null);
  recordNeed(db, 'T-2', ['ghost-ability']);
  assert.deepEqual(needsOf(db, t, remote), ['ghost-ability']);
  assert.equal(mayRun(db, t, remote, 'here'), false);
});

test('the first ask gets one more start with the names that exist; the second holds', () => {
  const db = board();
  ticket(db, 'T-3');
  const first = meetUnknown(db, 'T-3', remote, ['ghost-ability'], 'it reads the screen');
  assert.match(first.send, /No machine has ghost-ability.*it reads the screen.*abilities that exist: .*board-data/);
  assert.equal(db.alarms().length, 0, 'no alarm at the first ask');
  assert.deepEqual(meetUnknown(db, 'T-3', remote, ['ghost-ability']), { hold: true });
  assert.equal(db.alarms().length, 1);
});

test('three tickets that ask for the same unknown ability raise one alarm that names all three', () => {
  const db = board();
  for (const id of ['T-4', 'T-5', 'T-6']) { ticket(db, id); meetUnknown(db, id, remote, ['ghost-ability']); meetUnknown(db, id, remote, ['ghost-ability']); }
  const alarms = db.alarms().filter(a => a.key === 'no-ability:ghost-ability');
  assert.equal(alarms.length, 1);
  assert.equal(db.alarms().length, 1);
  for (const id of ['T-4', 'T-5', 'T-6']) assert.match(alarms[0].text, new RegExp(id));
  assert.match(alarms[0].text, /ghost-ability/);
});

test('an ability a busy machine has keeps its placement, with no alarm', () => {
  const db = board(), t = ticket(db, 'T-7');
  recordNeed(db, 'T-7', ['board-data']);
  assert.deepEqual(unknownOf(remote, ['board-data']), [], 'this machine has it, so it is not unknown');
  assert.deepEqual(needsOf(db, t, remote), ['board-data']);
  assert.equal(mayRun(db, t, remote, 'other'), false, 'it still waits for the machine that has it');
  assert.equal(mayRun(db, t, remote, 'here'), true);
  assert.equal(db.alarms().length, 0);
});

test('a held ticket waits on the same condition as a landing', () => { assert.equal(HOLD_ON, MERGE_WAIT); });
