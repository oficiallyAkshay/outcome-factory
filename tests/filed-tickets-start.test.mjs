// A fix ticket an outcome review files under an open outcome is filed ready (To Do), never in Backlog, so it runs (owner, 2026-12-09:
// OSS-1987, OSS-1978 and OSS-1979 sat in Backlog and never ran). Only a ticket that waits on an open pick is left out, and that one is never filed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';

function world() {
  const db = open(':memory:');
  const base = local({ db });
  const seen = [];
  const tracker = { ...base, create: t => { seen.push(t); return base.create(t); } };
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  return { db, tracker, seen, code: builtins({ tracker }).code };
}

test('the tickets of a "more" review are filed ready, not in Backlog', async () => {
  const { db, seen, code } = world();
  await code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'more', tickets: [{ title: 'Fix one' }, { title: 'Fix two', blockedBy: ['#1'] }] } } });
  assert.equal(seen.length, 2);
  assert.ok(seen.every(t => t.start === true && !t.backlog), 'every filed ticket asks to start');
  assert.ok(db.children('G').every(t => t.intent !== 'held'));
});

test('the head and tickets of a "files" review are filed ready, not in Backlog', async () => {
  const { db, seen, code } = world();
  const plan = { title: 'Fix the thing', goal: 'It works', lines: ['It works'], children: [{ title: 'Fix it', body: 'Do it', done: ['It works'], repo: 'r' }] };
  await code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'files', files: [plan] } } });
  assert.ok(seen.length >= 2);
  assert.ok(seen.every(t => t.start === true && !t.backlog));
});
