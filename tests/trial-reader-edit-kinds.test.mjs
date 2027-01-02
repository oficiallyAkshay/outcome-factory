// The replay of the reader trial also edits a ticket's title and body, sets its pull request, moves the heat and the capacity wait and
// raises an alarm on it: a row that one of these moves must reach a window through the stream, as a full read gives it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { replayReader, KINDS } from '../src/trial-reader.mjs';

const EDITS = ['a title changed', 'a body changed', 'a pull request set', 'a heat reading', 'a capacity wait', 'an alarm on a ticket'];

test('the trial holds every edit kind and the held rows equal a full read after each', async () => {
  assert.deepEqual(EDITS.filter(n => !KINDS.some(k => k[0] === n)), []);
  const dir = mkdtempSync(join(tmpdir(), 'reader-edits-')), file = join(dir, 'work.db');
  try {
    open(file, { log: () => {} }).close();
    const { out, state } = await replayReader({ dbFile: file, replay: KINDS.length * 2, lowPriority: false, timePass: false, wait: 5000 });
    assert.equal(state.stopped, null);
    assert.equal(out.checks, KINDS.length * 2);
    assert.equal(out.mismatches, 0, JSON.stringify(out.log));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
