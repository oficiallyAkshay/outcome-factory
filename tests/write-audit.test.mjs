// The hourly comparison of what GitHub shows with the turns the limiter gave (src/write-audit.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { hold, settle } from '../src/limiter.mjs';
import { auditWrites, compare, KEY, EVERY } from '../src/write-audit.mjs';

const T0 = 1_000_000_000_000, MIN = 60_000;
const mk = () => { let t = T0; const db = open(':memory:', { now: () => t }); return { db, at: ms => { t += ms; }, now: () => t }; };
// A write that took its turn and passed, as the one function of src/github-write.mjs does it.
const take = (f, kind, run) => { assert.equal(hold(f.db, 'github', kind, run), null); settle(f.db, 'github', kind, run, 'pass'); return f.now(); };
const hub = shown => ({ slug: 'acme/app', recentWrites: async since => shown.filter(w => w.at > since) });
const alarm = f => f.db.alarmed(KEY);

test('a planted write with no turn is named within the hour; a person\'s own write is counted and raises nothing', async () => {
  const f = mk();
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() }); // the first pass opens the window
  f.at(10 * MIN);
  const taken = take(f, 'pr.new', 'a');
  f.at(MIN);
  const shown = [
    { type: 'pr', id: 11, at: taken + 2_000, mark: 'branch of/x' },       // took its turn
    { type: 'pr', id: 12, at: f.now() - 30_000, mark: 'branch of/planted' }, // the factory, no turn
    { type: 'comment', id: 7, at: f.now() - 20_000, mark: '' },          // a person in a browser
    { type: 'issue', id: 8, at: f.now() - 10_000, mark: '' },
  ];
  f.at(EVERY - 11 * MIN + 1);
  const r = await auditWrites({ db: f.db, hubs: [hub(shown)], now: f.now() });
  assert.deepEqual(r.bypass.map(w => [w.type, w.id]), [['pr', 12]], 'only the planted write is named');
  assert.equal(r.people, 2, 'a person\'s writes are counted');
  assert.equal(alarm(f).count, 1, 'one alarm');
  const row = f.db.raw?.prepare?.(`SELECT text FROM alarms WHERE key=?`).get(KEY);
  if (row) assert.match(row.text, /branch of\/planted/, 'the alarm names what made it');
});

test('a clean hour clears the alarm; a pass runs once an hour; an unreadable repository leaves the window open', async () => {
  const f = mk();
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  f.at(EVERY);
  const bad = await auditWrites({ db: f.db, hubs: [hub([{ type: 'pr', id: 1, at: f.now() - 20 * MIN, mark: 'branch of/z' }])], now: f.now() });
  assert.equal(bad.bypass.length, 1); assert.equal(alarm(f).count, 1);
  assert.equal(await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() + MIN }), null, 'not yet an hour');
  f.at(EVERY);
  const down = { slug: 'acme/down', recentWrites: async () => { throw new Error('refused'); } };
  const r = await auditWrites({ db: f.db, hubs: [down], now: f.now() });
  assert.equal(r.failed.length, 1); assert.equal(alarm(f).count, 1, 'a failed read neither clears nor raises');
  f.at(EVERY);
  const ok = await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  assert.equal(ok.bypass.length, 0); assert.equal(alarm(f).count, 0, 'a clean hour clears it');
});

test('each turn covers one write of its own kind; a turn of another kind covers none', () => {
  const w = (type, at) => ({ type, id: at, at, mark: 'm' });
  const out = compare([w('pr', 1000), w('pr', 1500)], [{ kind: 'pr.new', at: 1200 }, { kind: 'comment', at: 1300 }]);
  assert.equal(out.bypass.length, 1, 'one turn covers one write');
});
