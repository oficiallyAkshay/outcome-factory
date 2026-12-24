// A review never files a ticket that waits on an open pick question: the pick files its own tickets when the owner answers (owner,
// 2026-12-09: OSS-1950 waited on a Pierless pick and wired the outcome ahead of its column).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { ask } from '../src/questions.mjs';

test('a review ticket that is blocked by an audit with an open pick question is not filed; the others are', async () => {
  const db = open(':memory:');
  const tracker = local({ db });
  const { code } = builtins({ tracker });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'AUD', source: 's', parent: 'G', job: 'build', intent: 'open' });
  ask(db, 'AUD', { need: { kind: 'ticket' }, text: 'The audit found 1 thing. Pick the ones to fix.', multi: true, picks: [{ key: 'a', label: 'A', text: 'x' }], choices: ['A', 'None of these'], suggestion: 'A', evidence: ['e'] });
  const ctx = { db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'more', tickets: [
    { title: 'Fix and merge what the owner picks', blockedBy: ['AUD'] }, { title: 'Write the page' }, { title: 'Link it', blockedBy: ['#2'] }] } } };
  const out = await code['outcome.apply'](ctx);
  const titles = db.children('G').filter(t => t.id !== 'AUD').map(t => t.title).sort();
  assert.deepEqual(titles, ['Link it', 'Write the page']);
  const link = db.children('G').find(t => t.title === 'Link it');
  assert.equal(link.blockers.length, 1, 'a reference to a filed ticket still holds');
  assert.ok(db.entries('G', 'note').some(e => /waits on an owner pick/.test(e.body.text)), 'the review says what it left out');
  assert.equal(out.verdict, 'more');
});
