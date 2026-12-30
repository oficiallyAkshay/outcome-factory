// Every ready ticket within its stream's slot count starts in the pass that sees it, while a place that can host it is free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { seats } from '../src/place.mjs';
import { scheduled } from '../src/router.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const build = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] };

test('a stream of 5 slots with 2 running picks the next 3 ready tickets in one pass and passes none', () => {
  const db = open(':memory:', { now: clock() });
  for (const id of ['r1', 'r2']) { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'x', lane: 'x' }); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build })); }
  for (let i = 1; i <= 6; i++) db.upsertTicket({ id: `T-${i}`, source: 'test', job: 'build', repo: 'x', lane: 'x', intent: 'open', title: `T-${i}`, blockers: [] });
  const remote = remoteOf({ cmd: ['runner'], slots: 3, repos: [] });
  const lanes = { total: 8, lanes: [{ id: 'x', catchAll: true, slots: 5 }], pools: [], spare: 0 };
  const seat = seats(db, { remote, total: 8, caps: { local: 5, remote: 3 } });
  const got = scheduled(db, { ...lanes, seat });
  assert.deepEqual(got.picks.map(p => p.ticket.id).sort(), ['T-1', 'T-2', 'T-3']);
  assert.deepEqual(got.passed, []);
});
