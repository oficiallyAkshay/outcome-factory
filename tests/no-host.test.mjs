// An unknown need is refused from every source. A need places nothing (adapters/agent/cells.mjs placesLeft): a ticket is never held for it.
// The names are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { needsOf, knownNeed } from '../src/needs.mjs';
import { checkConfig } from '../src/workflows.mjs';
import { refuseRepoKeys } from '../src/config.mjs';
import { placeRun } from '../src/place.mjs';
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

test('a ticket whose need no machine has is not held: it goes to the first place, and the place finds out by trying', () => {
  const db = board();
  ticket(db, 'T-1');
  const far = { ...remote, repoNeeds: { r: ['repo:ghost'] } };
  assert.equal(placeRun(db, db.ticket('T-1'), { remote: far, total: 4 }), 'remote');
  assert.equal(db.alarms().filter(a => a.key.startsWith('no-ability:')).length, 0);
});
