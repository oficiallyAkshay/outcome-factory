// A start that names many older saved stops (adapters/agent/resume.mjs) reads the ticket's entries a fixed number of times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { resumeFolder, writeResumed } from '../adapters/agent/resume.mjs';

// A ticket with `n` older saved stops, the first already named by an earlier run, then one start by r1 on a job's fenced handle.
async function start(n) {
  let t = 1000;
  const db = open(':memory:', { now: () => t++ });
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  for (let i = 1; i <= n + 1; i++) db.addEntry({ ticket: 'T-1', kind: 'saved', key: `saved:r0:${i}`, body: { run: 'r0', whole: true } });
  writeResumed(db, 'T-1', 'r0', { saved: 'saved:r0:1', handover: 'h' });
  const job = db.forRun('r1', db.run('r1').epoch);
  let reads = 0;
  const entries = job.entries;
  job.entries = (...a) => (reads++, entries(...a));
  await resumeFolder({ db: job, run: 'r1', ticket: db.ticket('T-1'), folder: '/nonexistent' });
  return { db, reads };
}

test('every older saved stop is named once, with keys in order, in a fixed number of reads', async () => {
  const few = await start(3), { db, reads } = await start(300);
  assert.equal(reads, few.reads);
  const mine = db.entries('T-1', 'resumed').filter(e => e.body.run === 'r1');
  assert.deepEqual(mine.map(e => e.key), Array.from({ length: 300 }, (_, i) => `resumed:r1:${i + 1}`));
  // the newest first (the one the run starts from), then the older ones as saved; saved:r0:1 was named before
  assert.deepEqual(mine.map(e => e.body.saved), ['saved:r0:301', ...Array.from({ length: 299 }, (_, i) => `saved:r0:${i + 2}`)]);
  assert.ok(mine.slice(1).every(e => e.body.handover === mine[0].body.handover && e.body.why === 'a later saved stop of the ticket carries this work on' && e.body.notes === 'none'));
});
