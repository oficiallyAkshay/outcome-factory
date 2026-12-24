// A fix-class alarm raised again and again files one fix ticket through the fix index and is marked acted (src/alarm-fix.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { unacted, fixRepeatingAlarms } from '../src/alarm-fix.mjs';

const BODY = 'Goal\n\n## Done when\n- Nothing repeats';
function board() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'F', source: 's', job: 'review', intent: 'open', title: 'Fix the alarms', body: BODY });
  return { db, adapters: { tracker: local({ db }) }, into: { under: 'F' } };
}
const raise = (db, n, key = 'engine:tick') => { for (let i = 0; i < n; i++) db.alarm({ key, text: 'tick: it broke', cause: 'broke' }); };

test('a fix alarm raised three times is unacted, files one ticket, and is then acted', async () => {
  const { db, adapters, into } = board();
  raise(db, 2);
  assert.equal(unacted(db).length, 0, 'two raises do not repeat enough');
  raise(db, 1);
  assert.equal(unacted(db).length, 1);
  const [id] = await fixRepeatingAlarms(db, adapters, { into });
  assert.match(db.ticket(id).title, /^Fix the repeating alarm engine:tick/);
  assert.equal(db.ticket(id).parent, 'F');
  assert.equal(unacted(db).length, 0);
  assert.equal(db.alarms()[0].acted, 1);
  raise(db, 1);
  assert.deepEqual(await fixRepeatingAlarms(db, adapters, { into }), [], 'an acted alarm files nothing more');
  assert.equal(db.children('F').filter(t => t.kind !== 'gate').length, 1);
});

test('an owner alarm and a wait alarm are not counted, and no open outcome leaves the alarm unacted', async () => {
  const { db, adapters, into } = board();
  raise(db, 4, 'engine:claude-login');
  raise(db, 4, 'engine:load');
  assert.equal(unacted(db).length, 0);
  raise(db, 3);
  assert.deepEqual(await fixRepeatingAlarms(db, adapters, { into: { under: 'missing' } }), []);
  assert.equal(unacted(db).length, 1);
  assert.deepEqual(await fixRepeatingAlarms(db, adapters, {}), []);
});

test('a new episode after a clear starts unacted again', async () => {
  const { db, adapters, into } = board();
  raise(db, 3);
  await fixRepeatingAlarms(db, adapters, { into });
  db.clearAlarm('engine:tick');
  raise(db, 3);
  assert.equal(unacted(db).length, 1);
});
