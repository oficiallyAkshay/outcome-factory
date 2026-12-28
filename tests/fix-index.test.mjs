// One fix index and one fix writer (src/fixes.mjs): every fix ticket the engine files by itself is built from an index entry, files
// through the ticket door, and reuses the open ticket of the same cause in place of a copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { FIXES, writeFix } from '../src/fixes.mjs';

const BODY = line => `Goal\n\n## Done when\n- ${line}`;
function board() {
  const db = open(':memory:');
  const adapters = { tracker: local({ db }) };
  db.upsertTicket({ id: 'F', source: 's', job: 'review', intent: 'open', title: 'Fix the watched crashes', body: BODY('Each crash is fixed') });
  return { db, adapters };
}
const fixesOf = db => db.children('F').filter(t => t.kind !== 'gate');

test('a fix kind added as an index entry alone files its ticket, reuses it while open, and files anew once it ended', async () => {
  const { db, adapters } = board();
  const index = { ...FIXES, slow: {
    trigger: 'a page that loads slowly', under: f => f.outcome, line: () => 1, causes: f => [`slow:${f.page}`], key: f => `slow:${f.page}:${f.at}`,
    title: f => `Fix: ${f.page} loads slowly`, body: f => `The page ${f.page} took ${f.ms} ms.\n\n## Done when\n- It loads in under a second.`,
  } };
  const a = await writeFix(db, adapters, 'slow', { outcome: 'F', page: 'home', ms: 4000, at: 1 }, index);
  assert.equal(a.reused, false);
  const t = db.ticket(a.id);
  assert.equal(t.title, 'Fix: home loads slowly');
  assert.equal(t.parent, 'F');
  assert.equal(t.line, 1);
  assert.match(t.body, /took 4000 ms/);
  assert.ok(db.entries('F', 'made').some(e => e.key === 'slow:home:1' && e.body.id === a.id), 'filed through the ticket door');
  const b = await writeFix(db, adapters, 'slow', { outcome: 'F', page: 'home', ms: 5000, at: 2 }, index);
  assert.deepEqual(b, { id: a.id, reused: true, cause: 'slow:home' });
  db.upsertTicket({ id: a.id, source: t.source, intent: 'closed' });
  const c = await writeFix(db, adapters, 'slow', { outcome: 'F', page: 'home', ms: 6000, at: 3 }, index);
  assert.equal(c.reused, false);
  assert.notEqual(c.id, a.id);
  assert.equal(fixesOf(db).length, 2);
  await assert.rejects(writeFix(db, adapters, 'none', {}, index), /no kind none/);
});
