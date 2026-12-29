// Each open of Home writes one row (src/home-opens.mjs). A slow open and an open that never draws read as not met.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openHome, rowOf, missed, record, load, FIELDS, LIMIT_MS, SHOWN_MS, CURRENT_MS, KEEP, chromeDrive } from '../src/home-opens.mjs';

const file = () => join(mkdtempSync(join(tmpdir(), 'home-opens-')), 'state', 'home-opens.jsonl');
const good = { shownMs: 200, currentMs: 800, minuteKb: 12.34, minuteRequests: 3, minuteEngineMs: 40, minutePageMs: 15, loadKb: 90, loadEngineMs: 120, listed: 20, compared: 20, wrong: 0 };

test('an open writes a row with every field and counts the GitHub calls it caused', async () => {
  const f = file();
  let calls = 10;
  const row = await openHome({ file: f, version: '1.2.3', drive: async () => { calls += 4; return good; }, github: () => calls, jobs: () => 2, now: () => 1000 });
  assert.deepEqual(Object.keys(row).sort(), [...FIELDS].sort());
  assert.equal(row.githubCalls, 4); assert.equal(row.jobs, 2); assert.equal(row.version, '1.2.3'); assert.equal(row.fresh, false);
  assert.deepEqual(load(f), [row]);
  assert.deepEqual(missed(row), []);
});

test('a planted slow open reads as not met', async () => {
  const f = file();
  const row = await openHome({ file: f, version: 'v', drive: async () => ({ ...good, shownMs: 4000 }), now: () => 1 });
  assert.equal(row.shownMs, 4000);
  assert.match(missed(row)[0], /4000 ms, over 300/);
});

test('a planted open that never draws, and one that fails, write the time limit and read as not met', async () => {
  const f = file();
  const never = await openHome({ file: f, version: 'v', drive: async () => ({ ...good, shownMs: null, currentMs: null }), now: () => 1 });
  const failed = await openHome({ file: f, version: 'v', drive: async () => { throw new Error('Chrome did not start'); }, now: () => 2 });
  for (const r of [never, failed]) { assert.equal(r.shownMs, LIMIT_MS); assert.equal(r.currentMs, LIMIT_MS); assert.ok(missed(r).length >= 2); assert.ok(r.why); }
  assert.match(failed.why, /Chrome did not start/);
  assert.equal(load(f).length, 2);
});

test('the limits: kept-answer figures within 0.3 s, current figures within 1 s', () => {
  assert.equal(SHOWN_MS, 300); assert.equal(CURRENT_MS, 1000);
  const at = (shownMs, currentMs, fresh = false) => missed(rowOf({ at: 1, version: 'v', fresh, got: { ...good, shownMs, currentMs } }));
  assert.deepEqual(at(300, 1000), []);
  assert.equal(at(301, 1000).length, 1);
  assert.equal(at(300, 1001).length, 1);
  assert.deepEqual(at(900, 1000, true), []); // a fresh open has no kept answer
  assert.equal(at(900, 1001, true).length, 1);
});

test('an open whose counters throw, or whose drive fails, still adds a row and logs why', async () => {
  const f = file(), logged = [];
  const row = await openHome({ file: f, version: 'v', drive: async () => { throw new Error('no Chrome found'); }, github: () => { throw new Error('x'); }, jobs: () => { throw new Error('y'); }, now: () => 5, log: m => logged.push(m) });
  assert.equal(row.shownMs, LIMIT_MS); assert.equal(load(f).length, 1);
  assert.match(logged[0], /no Chrome found/);
});

test('comparison counts of 0 read as not met', () => {
  assert.ok(missed(rowOf({ at: 1, version: 'v', got: { ...good, listed: 0, compared: 0 } })).includes('no figure was compared'));
});

test('a hot machine still opens and the row says hot; only the newest rows are kept', async () => {
  const f = file();
  const row = await openHome({ file: f, version: 'v', drive: async () => good, hot: async () => true, fresh: true, now: () => 1 });
  assert.equal(row.hot, true); assert.equal(row.fresh, true);
  for (let i = 0; i < 6; i++) record(f, { at: 10 + i }, { keep: 5 });
  assert.deepEqual(load(f).map(r => r.at), [11, 12, 13, 14, 15].map(x => x - 0).slice(0, 5));
  assert.equal(KEEP, 500);
  assert.equal(readFileSync(f, 'utf8').trim().split('\n').length, 5);
});

test('the browser half waits for every figure, then measures the second minute, and closes its page', async () => {
  const log = { closed: 0, removed: 0 };
  let t = 0, cpu = 0, pageCpu = 0;
  const handlers = {};
  const page = {
    onRequest: fn => { handlers.req = fn; }, onBytes: fn => { handlers.bytes = fn; },
    open: async () => {}, eval: async () => Date.now() - t0 >= 60,
    cpuMs: async () => pageCpu, close: async () => { log.closed++; },
  };
  const t0 = Date.now(); t = t0;
  const drive = chromeDrive({ chrome: 'x', url: 'u', figures: 'f', current: 'f', profile: 'p', engineCpu: () => cpu += 5, minuteAt: 150, minuteMs: 100,
    sleep: ms => new Promise(r => setTimeout(r, ms)), mkdtemp: () => 'tmp', rm: () => { log.removed++; }, connect: async () => page });
  setTimeout(() => { handlers.req(); handlers.bytes(2048); pageCpu = 30; }, 200);
  const got = await drive({ fresh: true, limitMs: 5000 });
  assert.ok(got.shownMs >= 60 && got.shownMs < 400);
  assert.equal(got.minuteRequests, 1); assert.equal(got.minuteKb, 2);
  assert.ok(got.minuteEngineMs >= 0 && got.minutePageMs === 30);
  assert.deepEqual(log, { closed: 1, removed: 1 });
});
