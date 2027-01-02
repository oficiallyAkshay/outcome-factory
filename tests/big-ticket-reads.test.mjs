// The oversized board: one ticket holds 18,877 save records (66 MB, as on the live board on 2026-12-30). A fixed set of reads loads no
// more than twice its recorded baseline, and no read of that ticket empties what the engine keeps of another ticket.
// The baseline is the text one pass of the set loads once the pile is left out of the reads (pull request 2501); before it each read
// of the ticket loaded the whole 66 MB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';

const SAVES = 18_877, SAVE_CHARS = 3_500;
const BASELINE_CHARS = 78_000; // the loaded text of the set below on the fixed code (77,392: the newest 20 saves, read once), rounded up
const save = i => ({ run: 'A#1', cause: 'x', head: 'a', files: [], leftOut: [], kept: null, commits: [], machine: 'm'.repeat(SAVE_CHARS), minutes: 1, tokens: i, whole: true });

test('a ticket of 66 MB of saves: the fixed reads load at most twice the baseline and keep the other tickets', () => {
  const db = open(':memory:', { log: () => {} });
  try {
    for (const id of ['A', 'B']) db.upsertTicket({ id, source: 't', title: id, job: 'build' });
    db.addEntry({ ticket: 'B', kind: 'note', key: 'n:B:1', body: { text: 'hello' } });
    db.addEntry({ ticket: 'A', kind: 'note', key: 'n:A:1', body: { text: 'first' } });
    for (let i = 1; i <= SAVES; i++) db.addEntry({ ticket: 'A', kind: 'saved', key: `saved:A#1:${i}`, body: save(i) });
    const b = db.shared.entries('B')[0];
    const before = db.entriesLoaded();
    for (let pass = 0; pass < 3; pass++) {
      db.shownEntries('A');
      db.saidEntries('A');
      db.shared.entries('B');
    }
    const loaded = db.entriesLoaded() - before;
    assert.ok(loaded <= 2 * BASELINE_CHARS, `the fixed reads loaded ${loaded} characters; the baseline is ${BASELINE_CHARS}`);
    assert.equal(db.shared.entries('B')[0], b, 'the entries kept for the other ticket were not cleared');
    db.addEntry({ ticket: 'A', kind: 'saved', key: 'saved:A#1:last', body: save(0) });
    db.shownEntries('A');
    assert.equal(db.shared.entries('B')[0], b, 'a new save does not clear the other tickets either');
  } finally { db.close(); }
});
