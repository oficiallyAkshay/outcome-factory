// A held step's alarm files nothing: its holds repeat by design, so they never add up to a recurring alarm cause.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { actOnAlarms, survey, STAND } from '../src/alarm-fix.mjs';

test('repeated holds of one stuck step file no fix ticket and are not surveyed', async () => {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  const adapters = { tracker: local({ db }) };
  db.upsertTicket({ id: 'P', source: 'local', title: 'Outcome', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'W', source: 'local', title: 'Work', parent: 'P', job: 'build', intent: 'open', repo: 'engine' });
  for (let n = 1; n <= 4; n++) { db.alarm({ key: 'engine:stuck:W:build/make', ticket: 'W', cause: 'agent-failed', text: `W: hold ${n}` }); t += STAND; }
  assert.equal(survey(db, { now: t, bootAt: 0 }).groups.length, 0);
  assert.deepEqual(await actOnAlarms(db, adapters, { into: { under: 'P', repo: 'engine' }, bootAt: 0 }), []);
  assert.equal(db.tickets().filter(x => /^Fix the recurring alarm/.test(x.title ?? '')).length, 0);
});
