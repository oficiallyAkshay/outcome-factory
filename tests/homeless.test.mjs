// A ticket nothing would ever run is named in one alarm once its grace passes (owner, 2026-12-19).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { tellHomeless, HOMELESS_GRACE } from '../src/intake.mjs';

const lanes = [{ id: 'live', key: 'repo', values: ['a'], slots: 1 }, { id: 'parked', key: 'repo', values: ['p'], mode: 'off', slots: 1 }, { id: 'rest', catchAll: true, slots: 1 }];
const alarm = db => db.alarms().find(a => a.key === 'homeless')?.text ?? null;

test('a ticket with no outcome is named after the grace, and no longer once it has one', () => {
  let at = 1000;
  const db = open(':memory:', { now: () => at });
  const put = (id, over) => db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', ...over });
  put('O', { repo: 'a', job: 'review' });
  put('LOOSE', { repo: 'a' });
  put('PARKED', { repo: 'p' });
  tellHomeless(db, lanes);
  assert.equal(alarm(db), null, 'a new ticket has its grace');
  at += HOMELESS_GRACE;
  tellHomeless(db, lanes);
  assert.match(alarm(db), /run LOOSE: give it a parent/);
  assert.doesNotMatch(alarm(db), /PARKED/);
  put('LOOSE', { repo: 'a', parent: 'O' });
  tellHomeless(db, lanes);
  assert.equal(alarm(db), null);
});
