// A build whose own ticket gains a sub-ticket goes on (live, 2026-12-23): the tracker adapter reads a ticket with a child as an
// outcome, so its job turned from build to review under the running build and the build was cancelled. Here the tracker's echo
// of that change reaches the controller while the build runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] };
const REVIEW = { id: 'review', steps: [{ id: 'children', kind: 'code', run: 'outcome.children' }, { id: 'review', kind: 'agent', index: '/review.md' }, { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };

function world(agent) {
  const db = open(':memory:');
  const adapters = { tracker: local({ db }), agent: { run: a => agent(db, a) } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 4 }], slots: 4, runbooks: { review: REVIEW, build: BUILD }, code, waits, adapters });
  db.upsertTicket({ id: 'R-1', source: 's', job: 'review', intent: 'open', body: '## Done when\n- Audit fixes ship\n      They do.' });
  db.upsertTicket({ id: 'A-1', source: 's', job: 'build', parent: 'R-1', intent: 'open', repo: 'r', line: 1 });
  return { db, c };
}
// What the tracker sends for the build's ticket once it has a child: a ticket with a child is read as an outcome.
let n = 0;
const echo = (db, extra = {}) => db.addEvent({ key: `e${++n}`, source: 's', type: 'ticket.upsert', ticket: 'A-1', payload: { id: 'A-1', source: 's', job: 'review', parent: 'R-1', intent: 'open', ...extra } });
const fix = db => db.upsertTicket({ id: 'F-1', source: 's', job: 'review', parent: 'A-1', intent: 'open', body: '## Done when\n- Fixed\n      It is.' });

test('a running build that gains a sub-ticket is not cancelled, and its fixes move to the round', async () => {
  let cancelled = null;
  const { db, c } = world((db, { ticket, signal }) => {
    if (ticket.id !== 'A-1') return { status: 'blocked', result: 'Which way?', choices: [{ label: 'A', description: 'a' }], suggestion: 'A', evidence: 'e' };
    fix(db); echo(db);
    return new Promise(done => { db.wake(); setTimeout(() => done({ status: 'done', result: 'filed the fixes' }), 50); signal?.addEventListener?.('abort', () => { cancelled = true; }); });
  });
  await c.tick(); await c.settle();
  await c.tick(); await c.settle();
  assert.equal(db.ticket('A-1').job, 'build', 'its job did not change under it');
  assert.notEqual(cancelled, true, 'the build was not cancelled');
  assert.equal(db.runsOf('A-1').filter(r => r.state === 'cancelled' || r.state === 'cancelling').length, 0);
  assert.equal(db.runsOf('A-1').filter(r => r.state === 'done').length, 1, 'the build ends as done');
  assert.equal(db.ticket('F-1').parent, 'R-1', 'the fixes sit under the round');
  assert.match(db.entries('A-1', 'note').map(e => e.body.text).join('\n'), /Its fixes are filed: F-1 moved to R-1/);
});

test('a ticket that already hangs this way is mended at the update: the sub-outcome moves to the round and it goes on as a build', async () => {
  const { db, c } = world(() => ({ status: 'done', result: 'ok' }));
  db.upsertTicket({ id: 'A-1', source: 's', job: 'review' }); // changed to an outcome by the tracker, before this fix
  const run = db.startRun({ id: 'run-old', ticket: 'A-1', job: 'build', lane: 'l' });
  db.endRun?.('run-old', 'cancelled');
  fix(db);
  echo(db);
  await c.tick(); await c.settle();
  assert.equal(db.ticket('A-1').job, 'build', 'it goes on as a build');
  assert.equal(db.ticket('F-1').parent, 'R-1', 'its sub-outcome sits under the round');
  assert.equal(db.children('A-1').length, 0);
  assert.match(db.entries('A-1', 'note').map(e => e.body.text).join('\n'), /Its fixes are filed/);
  void run;
});

test('a sub-outcome of an outcome that never ran as a build stays where it is', async () => {
  const { db, c } = world(() => ({ status: 'done', result: 'ok' }));
  db.upsertTicket({ id: 'A-1', source: 's', job: 'review' });
  db.upsertTicket({ id: 'F-1', source: 's', job: 'review', parent: 'A-1', intent: 'open', body: '## Done when\n- Fixed\n      It is.' });
  echo(db);
  await c.tick(); await c.settle();
  assert.equal(db.ticket('A-1').job, 'review');
  assert.equal(db.ticket('F-1').parent, 'A-1');
});
