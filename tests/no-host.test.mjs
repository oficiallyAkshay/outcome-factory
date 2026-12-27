// An unknown need is refused from every source, and a ticket no machine can host is held with one alarm per need (src/no-host.mjs).
// The names are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { needsOf, knownNeed } from '../src/needs.mjs';
import { checkConfig } from '../src/workflows.mjs';
import { refuseRepoKeys } from '../src/config.mjs';
import { holdNoHost } from '../src/no-host.mjs';
import { needWhy } from '../src/place.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';

const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['r'] });
const board = () => { let t = 1000; return open(':memory:', { now: () => ++t }); };
const ticket = (db, id, labels = []) => { db.upsertTicket({ id, source: 'local', title: id, job: 'build', repo: 'r', intent: 'open', labels, blockers: [] }); return db.ticket(id); };

test('a runbook step and a job kind that name a need off the list are refused with the name', () => {
  const cfg = { runbooks: { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'x.md', needs: ['ghost-ability'] }, { id: 'ok', kind: 'agent', index: 'x.md', needs: ['mac', 'repo:any'] }] } }, workflows: {} };
  const got = checkConfig(cfg);
  assert.equal(got.length, 1);
  assert.match(got[0], /build\/make: needs "ghost-ability", which is not on the list of needs/);
  assert.equal(knownNeed('board-data'), true);
});

test('a repository setting that names a need off the list is refused with the name', () => {
  const raw = needs => ({ adapters: { repos: { r: { needs } }, agent: { remoteSlots: { cmd: ['x'], slots: 1, repos: ['r'] } } } });
  assert.throws(() => refuseRepoKeys(raw(['ghost-ability']), {}), /needs a name that is not on the list of needs: r: ghost-ability/);
  assert.doesNotThrow(() => refuseRepoKeys(raw(['mac']), {}));
});

test('a needs label off the list is dropped, and the ticket gets one note that names it', () => {
  const db = board(), t = ticket(db, 'T-1', ['needs:ghost-ability', 'needs:mac']);
  assert.deepEqual(needsOf(db, t, remote), ['mac']);
  needsOf(db, t, remote);
  const notes = db.entries('T-1', 'note').filter(e => e.key.startsWith('needs-label:'));
  assert.equal(notes.length, 1);
  assert.match(notes[0].body.text, /needs:ghost-ability/);
});

test('a ticket no machine can host is held with the need named; one alarm lists every held ticket and clears when none waits', () => {
  const db = board();
  // A repository need no one has (not railwayOnly) is the one name that is on the list's shape and on no place.
  const far = { ...remote, repoNeeds: { r: ['repo:ghost'] } };
  const odd = { ...far, has: { ...far.has } };
  ticket(db, 'T-1'); ticket(db, 'T-2');
  const held = holdNoHost(db, odd);
  assert.deepEqual(held, { 'repo:ghost': ['T-1', 'T-2'] });
  const alarms = db.alarms().filter(a => a.key === 'no-ability:repo:ghost');
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /T-1, T-2/);
  assert.match(needWhy(db, db.ticket('T-1'), odd, { here: 1, other: 1, cells: 1 }), /^needs repo:ghost: no machine has repo:ghost\./);
  holdNoHost(db, odd);
  assert.equal(db.alarms().filter(a => a.key === 'no-ability:repo:ghost').length, 1, 'a second pass raises no second alarm');
  holdNoHost(db, remote);
  assert.equal(db.alarms().filter(a => a.key.startsWith('no-ability:')).length, 0, 'the alarm clears when no ticket waits for the need');
});
