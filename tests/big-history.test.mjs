// A ticket with a pile of saves costs the engine no more than its other entries: a screen gets the newest 20 of them, the reads of what a
// person said leave them out, and a read of the whole pile keeps the entries of every other ticket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { fromOwner } from '../src/inputs.mjs';

const save = (run, pad = '') => ({ run, cause: 'x', head: 'a', files: [], leftOut: [], kept: null, commits: [], machine: pad || 'm', minutes: 1, tokens: 0, whole: true });
test('the pile of saves is left out, and a read of it keeps the other tickets', () => {
  const db = open(':memory:', { log: () => {} });
  try {
    for (const id of ['A', 'B']) db.upsertTicket({ id, source: 't', title: id, job: 'build' });
    db.addEntry({ ticket: 'B', kind: 'note', key: 'n:B:1', body: { text: 'hello' } });
    db.addEntry({ ticket: 'A', kind: 'note', key: 'n:A:1', body: { text: 'first' } });
    for (let i = 1; i <= 50; i++) db.addEntry({ ticket: 'A', kind: 'saved', key: `saved:A#1:${i}`, body: save('A#1', 'x'.repeat(400_000)) });
    const shown = db.shownEntries('A');
    assert.deepEqual(shown.filter(e => e.kind === 'saved').map(e => e.key), Array.from({ length: 20 }, (_, i) => `saved:A#1:${31 + i}`));
    assert.equal(shown.filter(e => e.kind === 'note').length, 1);
    const b = db.shared.entries('B')[0];
    assert.equal(db.entries('A').length, 51 + db.entries('A', 'stage').length, 'the whole pile can still be read');
    assert.equal(db.shared.entries('B')[0], b, 'the other ticket is still kept');
    db.addEntry({ ticket: 'A', kind: 'instruction', key: 'n:A:2', body: { text: 'second' } });
    assert.deepEqual(db.saidEntries('A').map(e => e.key), ['n:A:1', 'n:A:2'], 'a new word is read at once');
    assert.deepEqual(db.saidEntries('A').filter(fromOwner), db.entries('A').filter(fromOwner));
    assert.equal(db.shownEntries('A').at(-1).key, 'n:A:2');
  } finally { db.close(); }
});
