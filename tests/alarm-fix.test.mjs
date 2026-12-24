// A repeating fix-class alarm gets one fix ticket and is marked acted; `alarms check unacted` counts what is left (src/alarm-fix.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fixRepeating, unactedCount, REPEATS } from '../src/alarm-fix.mjs';

function board() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'F', source: 's', job: 'review', intent: 'open', title: 'Fix the engine', body: 'Goal\n\n## Done when\n- It holds' });
  return { db, adapters: { tracker: local({ db }) }, rules: { filing: { alarms: { under: 'F' } } } };
}
const raise = (db, key, n, extra = {}) => { for (let i = 0; i < n; i++) db.alarm({ key, text: 'it failed', cause: 'it-failed', ...extra }); };

test('a fix alarm raised 3 times is filed once, marked acted and no longer counted; owner and short ones are never counted', async () => {
  const { db, adapters, rules } = board();
  raise(db, 'engine:tick', REPEATS - 1);
  raise(db, 'engine:restart', REPEATS + 2);
  raise(db, 'engine:load', REPEATS + 2, { until: db.now() + 60_000 });
  assert.equal(unactedCount(db), 0, 'two raises of a fix alarm, an owner alarm and a wait alarm are not counted');
  raise(db, 'engine:tick', 1);
  assert.equal(unactedCount(db), 1);
  const r = await fixRepeating(db, adapters, rules);
  assert.deepEqual([r.filed, r.reused, r.failed], [1, 0, []]);
  assert.equal(unactedCount(db), 0);
  assert.equal(db.children('F').filter(t => /alarm that repeats/.test(t.title)).length, 1);
  assert.match(db.alarms().find(a => a.key === 'engine:tick').action, /filed the fix/);
  assert.equal((await fixRepeating(db, adapters, rules)).filed, 0, 'nothing is filed twice');
});

test('with no filing outcome nothing is filed; with one, each alarm of its own cause gets a ticket', async () => {
  const { db, adapters, rules } = board();
  raise(db, 'engine:tick', REPEATS);
  raise(db, 'engine:step', REPEATS, { cause: 'it-failed' });
  const none = await fixRepeating(db, adapters, {});
  assert.equal(none.filed, 0);
  assert.equal(unactedCount(db), 2, 'with no fix outcome both stay unacted');
  const a = db.alarms().find(x => x.key === 'engine:tick'), b = db.alarms().find(x => x.key === 'engine:step');
  assert.equal(a.cause, 'engine:tick:it-failed');
  assert.notEqual(a.cause, b.cause);
  const r = await fixRepeating(db, adapters, rules);
  assert.equal(r.filed, 2);
  assert.equal(unactedCount(db), 0);
});
