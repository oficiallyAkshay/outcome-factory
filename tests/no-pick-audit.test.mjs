import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { fileChild } from '../src/child.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { rulesNoPick, noPick, withAsked } from '../src/roles.mjs';

const RULED = 'Run the weekly audit of the sample repository.\n\nThe owner gets no pick for this audit (ruled 2026-12-22): fix every finding.';
const parentOf = db => db.upsertTicket({ id: 'P', source: 's', title: 'Parent: run the weekly audit again', body: RULED, job: 'review', intent: 'open', roles: ['owner-review'] });
const arm = (db, adapters, id, outputs, n = 7) => {
  let armed = 0;
  const { code } = builtins({ ...adapters, github: { armMerge: async () => { armed++; return 'armed'; } } });
  db.startRun({ id: `r${n}`, ticket: id, job: 'build' });
  db.setPr(`r${n}`, n);
  return code['github.pr.arm']({ db, run: `r${n}`, ticket: db.ticket(id), outputs }).then(() => armed);
};

test('the text of an audit rules no pick; a quoted line, and a ticket that is no audit, do not', () => {
  assert.equal(rulesNoPick({ title: 'Sample Audit (2026-12-22)', body: RULED }), true);
  assert.equal(rulesNoPick({ title: 'Sample Audit', body: 'Owner review: no' }), true);
  assert.equal(rulesNoPick({ title: 'Sample Audit', body: 'The old text said "the owner gets no pick".' }), false);
  assert.equal(rulesNoPick({ title: 'Change the page', body: 'The owner gets no pick here.' }), false);
  assert.equal(rulesNoPick({ title: 'Sample Audit', body: 'Bring the owner three options.' }), false);
  assert.deepEqual(withAsked(['owner-review', 'engine'], { title: 'Sample Audit', body: RULED }), ['engine']);
  // A child of a ruled audit is kept from the role too, unless its own text asks the owner.
  assert.equal(noPick({ title: 'Round 2', body: 'Run it again.' }, { title: 'Audit', body: RULED }), true);
  assert.equal(noPick({ title: 'New header', body: 'Bring the owner three options.' }, { title: 'Audit', body: RULED }), false);
});

test('a scheduled audit round whose parent rules no pick is filed without the owner-review role', async () => {
  const db = open(':memory:');
  parentOf(db);
  assert.deepEqual(db.ticket('P').roles, []); // the parent's own record loses the mark as it is stored
  const adapters = { tracker: local({ db }) };
  // The schedule files the next round from its parent: the parent's roles named, the round's text its own.
  const id = await fileChild(db, adapters, 'P', { title: 'Sample Audit (2026-12-29)', body: 'Run the weekly audit of the sample repository.', job: 'build', roles: ['owner-review'], key: 'round' });
  assert.deepEqual(db.ticket(id).roles, ['engine']);
  assert.deepEqual(await adapters.tracker.roles(id), ['engine']);
  // A round with no roles named does not take the role from its parent either.
  const next = await fileChild(db, adapters, 'P', { title: 'Sample Audit (2027-01-05)', body: RULED, job: 'build', key: 'round2' });
  assert.deepEqual(db.ticket(next).roles, ['engine']);
  // A ticket under it whose own text asks the owner is still for his look.
  const look = await fileChild(db, adapters, 'P', { title: 'New header', body: 'Bring the owner three options.', job: 'build', key: 'look' });
  assert.deepEqual(db.ticket(look).roles, ['owner-review', 'engine']);
});

test('a pull request of such a round with no picture merges with no question, and the ticket says why', async () => {
  const db = open(':memory:');
  parentOf(db);
  const adapters = { tracker: local({ db }) };
  const id = await fileChild(db, adapters, 'P', { title: 'Sample Audit (2026-12-29)', body: RULED, job: 'build', roles: ['owner-review'], key: 'round' });
  assert.equal(await arm(db, adapters, id, { build: { result: 'code, docs and tests', attachments: ['.report/audit.md'] } }), 1);
  assert.equal(db.openQuestion(id), null);
  const notes = db.entries(id, 'note').filter(e => e.key === `no-look:${id}:7`);
  assert.equal(notes.length, 1);
  assert.match(notes[0].body.text, /No merge question: this audit's text rules that the owner gets no pick, and the change names no picture/);
});

test('a pull request of such a round that changes a look still asks, with its pictures', async () => {
  const db = open(':memory:');
  parentOf(db);
  const dir = mkdtempSync(join(tmpdir(), 'no-pick-'));
  writeFileSync(join(dir, 'before-after.png'), 'x');
  const adapters = { tracker: local({ db }), agent: { dir: async () => dir } };
  const id = await fileChild(db, adapters, 'P', { title: 'Sample Audit (2026-12-29)', body: RULED, job: 'build', key: 'round' });
  await assert.rejects(() => arm(db, adapters, id, { build: { result: 'a new header', attachments: ['before-after.png'] } }),
    e => e.blocked && e.question.approval === `merge:${id}:7` && e.question.files.length === 1 && e.question.files[0] === join(dir, 'before-after.png'));
  assert.equal(db.entries(id, 'note').some(e => e.key?.startsWith('no-look:')), false);
  // A round whose own text does not rule (only its parent's does) still asks for a look, and merges with no question without one.
  const plain = await fileChild(db, adapters, 'P', { title: 'Sample Audit (2027-01-05)', body: 'Run the weekly audit of the sample repository.', job: 'build', key: 'plain' });
  await assert.rejects(() => arm(db, adapters, plain, { build: { result: 'a new header', attachments: ['before-after.png'] } }, 8),
    e => e.blocked && e.question.approval === `merge:${plain}:8` && e.question.files[0] === join(dir, 'before-after.png'));
  const bare = await fileChild(db, adapters, 'P', { title: 'Sample Audit (2027-01-12)', body: 'Run the weekly audit of the sample repository.', job: 'build', key: 'bare' });
  assert.equal(await arm(db, adapters, bare, { build: { result: 'code and tests' } }, 9), 1);
  assert.equal(db.entries(bare, 'note').filter(e => e.key === `no-look:${bare}:9`).length, 1);
});

test('an open ticket stored with the mark loses it when the database opens, and when the tracker sends it again', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'no-pick-db-')), 'of.db');
  let db = open(path);
  db.upsertTicket({ id: 'P', source: 's', title: 'Parent: run the weekly audit again', body: 'Run it.', job: 'review', intent: 'open', roles: ['owner-review'] });
  db.upsertTicket({ id: 'R', source: 's', title: 'Sample Audit (2026-12-22)', body: 'Run it.', parent: 'P', intent: 'open', roles: ['owner-review'] });
  db.upsertTicket({ id: 'L', source: 's', title: 'New header', body: 'Bring the owner three options.', parent: 'P', intent: 'open', roles: ['owner-review'] });
  db.close();
  // The ruling reaches the stored text with no role change (as an engine before this rule stored it).
  const raw = new DatabaseSync(path);
  raw.prepare('UPDATE tickets SET body=? WHERE id=?').run(RULED, 'P');
  raw.close();
  db = open(path);
  assert.deepEqual(db.ticket('P').roles, []);
  assert.deepEqual(db.ticket('R').roles, []); // its parent rules no pick
  assert.deepEqual(db.ticket('L').roles, ['owner-review']); // its own text asks him
  db.upsertTicket({ id: 'R', source: 's', roles: ['owner-review'] }); // the tracker's record still names the role
  assert.deepEqual(db.ticket('R').roles, []);
  db.close();
});
