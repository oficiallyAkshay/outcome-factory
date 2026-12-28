// A switched-off limiter names who, why and until when, comes on by itself at the end, and the hourly audit names each write it let through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { isEnabled, setEnabled, watchSwitch, OFF_ALARM, OFF_DEFAULT, OFF_MAX } from '../src/limiter.mjs';
import { auditWrites, EVERY, KEY } from '../src/write-audit.mjs';
import { assertValid } from '../src/schema.mjs';

const T0 = 1_000_000_000_000, MIN = 60_000, HOUR = 60 * MIN;
const mk = () => { let t = T0; const db = open(':memory:', { now: () => t }); return { db, at: ms => { t += ms; }, now: () => t }; };
const text = db => db.raw.prepare('SELECT text FROM alarms WHERE key=?').get(OFF_ALARM)?.text;

test('switching off stores who, why and an end; it is on again at the end with no one acting', () => {
  const f = mk();
  setEnabled(f.db, false, { by: 'sam', why: 'a test of bulk work', until: new Date(T0 + 2 * HOUR).toISOString() });
  assert.equal(isEnabled(f.db), false);
  assert.match(text(f.db), /off by sam since .* because a test of bulk work\. It comes on again at/);
  f.at(2 * HOUR - MIN); assert.equal(isEnabled(f.db), false);
  f.at(2 * MIN); assert.equal(isEnabled(f.db), true, 'on at the end');
  watchSwitch(f.db); assert.equal(f.db.alarmed(OFF_ALARM).count, 0, 'the alarm clears');
  setEnabled(f.db, false, { by: 'sam', why: 'a test of bulk work', until: new Date(T0 + 2 * HOUR).toISOString() }); // the same config line read again
  assert.equal(isEnabled(f.db), true, 'the same line does not switch it off a second time');
});

test('no end named: off for the default, never longer than the cap; a switch with no name still says so', () => {
  const f = mk();
  setEnabled(f.db, false);
  assert.match(text(f.db), /not named.*not given/);
  f.at(OFF_DEFAULT + MIN); assert.equal(isEnabled(f.db), true);
  const g = mk();
  setEnabled(g.db, false, { by: 'sam', why: 'x', until: new Date(T0 + 90 * HOUR).toISOString() });
  g.at(OFF_MAX + MIN); assert.equal(isEnabled(g.db), true, 'an end far away is cut to the cap');
});

test('switching on clears the record and the alarm', () => {
  const f = mk();
  setEnabled(f.db, false, { by: 'sam', why: 'x' });
  setEnabled(f.db, true);
  assert.equal(isEnabled(f.db), true);
  assert.equal(f.db.alarmed(OFF_ALARM).count, 0);
});

test('the audit names each write that took no turn, in its record and in the alarm of the switch', async () => {
  const f = mk();
  const hub = shown => ({ slug: 'acme/app', recentWrites: async since => shown.filter(w => w.at > since) });
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  setEnabled(f.db, false, { by: 'sam', why: 'bulk', until: new Date(T0 + 5 * HOUR).toISOString() });
  f.at(EVERY);
  const shown = [{ type: 'pr', id: 31, at: f.now() - 40 * MIN, mark: 'branch of/b-one' }, { type: 'issue', id: 32, at: f.now() - 41 * MIN, mark: 'branch of/b-two' }];
  const r = await auditWrites({ db: f.db, hubs: [hub(shown)], now: f.now() });
  assert.equal(r.unturned, 2);
  assert.deepEqual(r.unturnedWrites.map(w => [w.repo, w.type, w.id]).sort(), [['acme/app', 'issue', 32], ['acme/app', 'pr', 31]]);
  assert.match(text(f.db), /Writes with no turn: acme\/app pr 31; acme\/app issue 32|Writes with no turn: acme\/app issue 32; acme\/app pr 31/);
  assert.equal(f.db.alarmed(KEY).count, 0, 'no bypass alarm: the switch is the cause');
});

test('the config schema takes limiter.off and refuses another key in it', () => {
  const cfg = { limiter: { enabled: false, off: { by: 'sam', why: 'x', until: '2026-12-29T00:00:00Z' } } };
  assert.doesNotThrow(() => assertValid('config', cfg));
  assert.throws(() => assertValid('config', { limiter: { off: { who: 'x' } } }));
});

test('the same switch read again at each start and config change is one raise, not many', () => {
  const f = mk();
  for (let i = 0; i < 3; i++) setEnabled(f.db, false, { by: 'sam', why: 'bulk', until: new Date(T0 + 5 * HOUR).toISOString() });
  watchSwitch(f.db);
  assert.equal(f.db.alarmed(OFF_ALARM).count, 1);
});
