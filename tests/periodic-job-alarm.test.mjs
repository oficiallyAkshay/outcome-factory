import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serial, alarmed } from '../src/intake.mjs';

const fakeDb = () => { const rows = []; return { rows, alarms: () => rows, clearAlarm: key => { const i = rows.findIndex(r => r.key === key); if (i >= 0) rows.splice(i, 1); }, alarm: ({ key, text }) => { rows.push({ key, text, count: 1 }); } }; };

for (const [what, key] of [['stale', 'engine:stale'], ['strays', 'engine:strays'], ['words', 'engine:words'], ['gitCleanup', 'engine:gitCleanup']]) {
  test(`${what}: three failing passes over 5 minutes raise ${key}, a good pass clears it`, async () => {
    const db = fakeDb(), real = Date.now, logged = [];
    let t = 1_000_000, fail = true;
    Date.now = () => t;
    try {
      const one = serial(e => logged.push(e.message))(alarmed(db, what, async () => { if (fail) throw new Error('boom'); }));
      for (let i = 0; i < 3; i++) { await one(); t += 3 * 60_000; }
      assert.deepEqual(db.rows.map(r => r.key), [key]);
      assert.equal(logged.length, 3, 'the log line stays');
      fail = false;
      await one();
      assert.deepEqual(db.rows, []);
    } finally { Date.now = real; }
  });
}
