// The reader trial on a board of the live size (6,400 tickets, tests/fixtures/load-board.mjs): it replays in a process of its own and
// that process holds less than the 1 GB limit, with every answer of the front process equal to a full read. A trial that counted the
// engine's own memory too held 2.67 GB on this board and failed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { board } from './fixtures/load-board.mjs';
import { replayInChild, MAX_RSS, KINDS } from '../src/trial-reader.mjs';

test('the isolated replay on 6,400 tickets holds under 1 GB and equals a full read at every change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reader-size-')), file = join(dir, 'work.db');
  try {
    const { db } = board(file);
    assert.equal(db.raw.prepare('SELECT count(*) n FROM tickets').get().n >= 6400, true);
    db.close();
    const replay = KINDS.length * 3; // every kind of change, three times
    const { out, state } = await replayInChild({ dbFile: file, lanes: [{ id: 'main', catchAll: true, slots: 1 }], replay, maxRss: MAX_RSS });
    assert.equal(state.stopped, null);
    assert.ok(state.peak > 0 && state.peak < MAX_RSS, `peak ${state.peak} bytes against ${MAX_RSS}`);
    assert.equal(out.checks, replay);
    assert.equal(out.mismatches, 0, JSON.stringify(out.log));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
