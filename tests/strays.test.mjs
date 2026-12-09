import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { settleStrays } from '../src/strays.mjs';

// A fake GitHub adapter: the open pull requests, and what was closed.
const hub = prs => ({ closed: [], async openPrs(prefix) { return prs.filter(p => p.head.startsWith(prefix)); },
  async closePr(number, comment) { this.closed.push({ number, comment }); } });
const board = () => {
  const db = open(':memory:');
  for (const id of ['T-1', 'T-2', 'T-3', 'T-4']) db.upsertTicket({ id, source: 'tracker', job: 'build', intent: 'open' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' }); // live
  db.startRun({ id: 'r2', ticket: 'T-2', job: 'build' }); db.moveRun('r2', ['running'], 'failed'); // stray
  db.startRun({ id: 'r3', ticket: 'T-3', job: 'build' }); db.moveRun('r3', ['running'], 'done'); // its runbook left the pull request open
  return db;
};
const prs = [{ number: 1, head: 'of/T-1' }, { number: 2, head: 'of/T-2' }, { number: 3, head: 'of/T-3' }, { number: 4, head: 'of/T-9' }, { number: 5, head: 'feature/x' }];

test('a pull request with no live run is closed with a comment by default', async () => {
  const db = board(), g = hub(prs);
  await settleStrays(db, [g]);
  assert.deepEqual(g.closed.map(c => c.number), [2, 4]);
  assert.match(g.closed[0].comment, /no live run/);
  assert.match(db.entries('T-2', 'finding').at(-1).body.error, /closed pull request 2/);
});

test('a pull request with no live run is adopted when the config says adopt: an open ticket keeps it for its next run', async () => {
  const db = board(), g = hub(prs);
  await settleStrays(db, [g], { strays: 'adopt' });
  assert.deepEqual(g.closed.map(c => c.number), [4]); // no ticket here can adopt it
  assert.match(db.entries('T-2', 'finding').at(-1).body.error, /adopted pull request 2/);
  assert.deepEqual(db.pendingEvents().map(e => [e.type, e.ticket]), [['restart', 'T-2']], 'the sweep asks for the restart as an event; the controller reopens the ticket');
  assert.equal(db.ticket('T-2').stage, 'stopped');
});

test('a ticket whose last runs all failed is adopted no more: its pull request is closed, with the reason on the ticket', async () => {
  const db = board(), g = hub([{ number: 2, head: 'of/T-2' }]);
  await settleStrays(db, [g], { strays: 'adopt', limit: 2 });
  assert.deepEqual(g.closed, [], 'one failed run: adopted');
  db.reopen('T-2');
  db.startRun({ id: 'r2b', ticket: 'T-2', job: 'build' }); db.moveRun('r2b', ['running'], 'failed');
  await settleStrays(db, [g], { strays: 'adopt', limit: 2 });
  assert.deepEqual(g.closed.map(c => c.number), [2]);
  assert.match(db.entries('T-2', 'finding').at(-1).body.error, /last 2 runs of its ticket failed/);
});

test('the live-run test of a stray sweep reads OPEN_RUN, so a new open state keeps its pull request', async () => {
  const { OPEN_RUN } = await import('../src/stage.mjs');
  const { readFileSync } = await import('node:fs');
  assert.doesNotMatch(readFileSync(new URL('../src/strays.mjs', import.meta.url), 'utf8'), /'waiting'/, 'strays.mjs must not list run states again');
  for (const state of OPEN_RUN) {
    const db = open(':memory:'), g = hub([{ number: 1, head: 'of/T-1' }]);
    db.upsertTicket({ id: 'T-1', source: 'tracker', job: 'build', intent: 'open' });
    db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
    db.raw.prepare('UPDATE runs SET state=? WHERE id=?').run(state, 'r1');
    await settleStrays(db, [g]);
    assert.deepEqual(g.closed, [], `a run in ${state} keeps its pull request`);
  }
});
