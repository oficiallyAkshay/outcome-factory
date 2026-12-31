// A ticket given 501 rows of one kind raises one alarm, not one for each row; a pass again raises no second; the alarm clears under the limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runawayPass, RUNAWAY_ROWS } from '../src/runaway-rows.mjs';

test('501 rows of one kind raise one alarm', () => {
  const db = open(':memory:', { log: () => {} });
  try {
    for (const id of ['A', 'B']) db.upsertTicket({ id, source: 't', title: id, job: 'build' });
    for (let i = 0; i < RUNAWAY_ROWS; i++) db.addEntry({ ticket: 'A', kind: 'saved', key: `saved:A:${i}`, body: { run: 'A#1' } });
    for (let i = 0; i < 300; i++) db.addEntry({ ticket: 'B', kind: 'note', key: `n:B:${i}`, body: { text: 'x' } });
    assert.equal(runawayPass(db), 0, 'exactly the limit is no runaway');
    assert.equal(db.alarms().filter(a => a.key.startsWith('engine:runaway-rows:')).length, 0);
    db.addEntry({ ticket: 'A', kind: 'saved', key: 'saved:A:last', body: { run: 'A#1' } });
    assert.equal(runawayPass(db), 1);
    runawayPass(db); db.addEntry({ ticket: 'A', kind: 'saved', key: 'saved:A:more', body: { run: 'A#1' } }); runawayPass(db);
    const alarms = db.alarms().filter(a => a.key.startsWith('engine:runaway-rows:') && a.count > 0);
    assert.equal(alarms.length, 1, 'one alarm');
    assert.equal(alarms[0].key, 'engine:runaway-rows:A:saved');
    assert.equal(alarms[0].count, 1, 'raised once, not once for each pass or row');
  } finally { db.close(); }
});
