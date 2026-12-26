// A reverted fix keeps why it was reverted on its own ticket, as a held fix keeps why it holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { writeFix } from '../src/fixes.mjs';
import { revertFixes } from '../src/watch.mjs';

test('the revert writes the reverted reason on the fix ticket', async () => {
  const db = open(':memory:');
  const comments = [];
  const tracker = local({ db });
  const adapters = { tracker: { ...tracker, defaultJob: tracker.defaultJob, comment: async (id, text, key) => { comments.push({ id, text, key }); } } };
  db.upsertTicket({ id: 'G', source: 'local', job: 'review', intent: 'open', title: 'Parent: a thing holds', body: '## Done when\n- It holds\n  It holds.', repo: 'r' });
  db.lines('G');
  const fix = await writeFix(db, adapters, 'proof', { outcome: 'G', l: { line: 1, text: 'It holds' }, run: 'G#proof-1', title: 'Fix: It holds', body: 'Red.\n\nDone when:\n- It holds' });
  db.startRun({ id: `${fix.id}#1`, ticket: fix.id, job: 'build', lane: 'l', owner: 'test' });
  db.setPr(`${fix.id}#1`, 12);
  const [rev] = await revertFixes(db, 'W', [{ fingerprint: 'crash-a', fix: fix.id, fixedIn: 'abc', state: '1.0' }], adapters);
  const c = comments.find(x => x.id === fix.id);
  assert.ok(c, 'the fix ticket got a comment');
  assert.match(c.text, /Reverted: crash-a is still seen on 1\.0/);
  assert.ok(c.text.includes(rev.id));
});
