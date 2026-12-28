// A run that the rule leaves only the engine machine (it failed on the other places), held by the heat cap, says so on its card and
// logs one line when the wait starts.
// Live, 2026-12-27: the cap held this machine at 1 of 3 slots; two runs that run only here waited 27 minutes under a card that said
// "a free slot may host it" (it counted the other machine and Railway, which cannot host them) and the log named neither.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { explainer, markHeatWait } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { seats } from '../src/place.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';

const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['far'] }), total = 5;
const runbook = { id: 'build', steps: [{ id: 'work', kind: 'agent', index: '/build.md' }] };

function board() {
  const db = open(':memory:');
  for (const id of ['H1', 'H2']) db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', blockers: [], repo: 'near' });
  assert.ok(db.startRun({ id: 'H1#1', ticket: 'H1', job: 'build', lane: 'main', ttl: 60_000, runbook }));
  // H2 failed on the other machine, and no Railway cell is in the settings: this machine is its next place.
  assert.ok(db.startRun({ id: 'H2#1', ticket: 'H2', job: 'build', lane: 'main', ttl: 60_000, runbook }));
  assert.ok(db.moveRun('H2#1', ['running'], 'waiting'));
  db.kvJson('failedat:H2#1', [{ at: 'other', why: 'its job was refused' }]);
  db.setHeat({ total: 3, reason: 'hot', machines: ['this machine'], slots: { local: { settings: 3, total: 1 }, remote: { settings: 2, total: 2 } } });
  const L = layoutOf([{ id: 'main', catchAll: true, slots: total }], total, []);
  const seat = () => seats(db, { remote, total, caps: { local: 1, remote: 2 } });
  return { db, L, seat };
}

test('a run the rule leaves this machine alone, held by the heat cap, names the cap, the machine and the slots', () => {
  const { db, L, seat } = board();
  const w = explainer(db, L, { seat, remote }).explain(db.ticket('H2'));
  assert.equal(w.code, 'heat');
  assert.match(w.text, /heat cap/);
  assert.match(w.text, /this machine/);
  assert.match(w.text, /1 of 3 slots/);
  assert.doesNotMatch(w.text, /free slot may host/);
});

test('the log has one line when the heat wait starts and none at the next tick', () => {
  const { db, L, seat } = board();
  const lines = [];
  markHeatWait(db, L, { seat, remote, log: l => lines.push(l) });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^H2 waits: the heat cap holds this machine at 1 of 3 slots/);
  markHeatWait(db, L, { seat, remote, log: l => lines.push(l) });
  assert.equal(lines.length, 1, 'no second line at the next tick');
  db.setHeat(null);
  markHeatWait(db, L, { seat, remote, log: l => lines.push(l) });
  db.setHeat({ total: 3, reason: 'hot', machines: ['this machine'], slots: { local: { settings: 3, total: 1 }, remote: { settings: 2, total: 2 } } });
  markHeatWait(db, L, { seat, remote, log: l => lines.push(l) });
  assert.equal(lines.length, 2, 'a new wait logs again');
});
