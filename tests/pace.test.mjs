// The wakes of other processes join a pass (src/pace.mjs): each has a pass that starts after it, within the bound, on a fake clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pace, GAP_MS, REST_MS } from '../src/pace.mjs';
import { open } from '../src/db.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A seeded random generator (mulberry32), so a failure repeats.
const random = seed => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// The loop of bin/of.mjs on a fake clock: one pass at a time, at most one more queued behind it.
function engine(length) {
  let t = 0, busy = null, queued = false, timer = null;
  const starts = [], joined = [];
  const p = pace(() => { if (busy === null) start(); else queued = true; }, { now: () => t, later: (fn, ms) => (timer = { fn, at: t + ms }), stop: had => { if (had && had === timer) timer = null; } });
  function start() { queued = false; p.began(); starts.push(t); busy = t + length(); }
  const step = to => {
    for (;;) {
      const due = Math.min(busy ?? Infinity, timer?.at ?? Infinity);
      if (due > to) break;
      t = due;
      if (timer && timer.at === due) { const { fn } = timer; timer = null; fn(); } else { p.ended(); busy = null; if (queued) start(); }
    }
    t = to;
  };
  return { p, step, starts, joined, now: () => t, busyUntil: () => busy, soon: () => { joined.push(t); p.soon(); } };
}

test('every wake has a pass that starts after it: an urgent one at the end of the pass in hand, a joined one at the gap or after the rest', () => {
  for (let seed = 1; seed <= 1000; seed++) {
    const next = random(seed), scale = [2, 20, 200, 700][seed % 4];
    const e = engine(() => 1 + Math.floor(next() * scale)), wakes = [];
    let t = 0;
    for (let i = 0; i < 30; i++) {
      t += Math.floor(next() * scale * (next() < 0.2 ? 5 : 1));
      e.step(t);
      const urgent = next() < 0.2, end = e.busyUntil();
      wakes.push({ at: t, urgent, by: urgent ? end ?? t : Math.max(t + GAP_MS, (end ?? t) + Math.min(REST_MS, scale)) });
      if (urgent) e.p.go(); else e.soon();
    }
    e.step(t + 100_000);
    for (const w of wakes) {
      const pass = e.starts.find(s => s >= w.at);
      assert.ok(pass !== undefined && pass <= w.by, `seed ${seed}: the wake at ${w.at} waited until ${pass}, bound ${w.by}`);
    }
  }
});

test('a quiet engine starts at once, and joined wakes start a pass at most once in three pass lengths', () => {
  const e = engine(() => 100);
  e.soon();
  assert.deepEqual(e.starts, [0]);
  for (let t = 10; t <= 3000; t += 10) { e.step(t); e.soon(); }
  const gaps = e.starts.slice(2).map((s, i) => s - e.starts[i + 1]);
  assert.ok(gaps.every(g => g === 300), `gaps ${gaps}`);
  const small = engine(() => 5);
  small.soon(); small.step(6); small.soon(); small.step(100);
  assert.deepEqual(small.starts, [0, 15]);
});

test('a long pass is followed by a rest as long as itself, at most REST_MS, and an urgent wake ends the rest', () => {
  for (const [length, rest] of [[900, 900], [5000, REST_MS]]) {
    const e = engine(() => length);
    e.soon();
    for (let t = 50; t <= 40_000; t += 50) { e.step(t); e.soon(); }
    const gaps = e.starts.slice(1).map((s, i) => s - e.starts[i]);
    assert.ok(gaps.length > 3 && gaps.every(g => g === length + rest), `gaps ${gaps}`);
  }
  const e = engine(() => 900);
  e.soon(); e.step(100); e.soon(); e.step(1000);
  assert.deepEqual(e.starts, [0], 'the joined wake waits in the rest');
  e.p.go();
  assert.deepEqual(e.starts, [0, 1000]);
});

test('a joined wake waits no longer than the gap when the clock steps back', () => {
  let t = 1_000_000_000, waits = [];
  const p = pace(() => {}, { now: () => t, later: (fn, ms) => (waits.push(ms), {}), stop: () => {} });
  p.began(); t += 200; p.ended();
  t -= 3_600_000;
  p.soon();
  assert.deepEqual(waits, [GAP_MS]);
});

test('a write of another process wakes as joined, a wake of this process does not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-pace-'));
  const engineDb = open(join(dir, 'w.db')), other = open(join(dir, 'w.db'));
  const got = [];
  engineDb.on('event', ev => got.push(ev?.joined ?? false));
  engineDb.wake();
  await new Promise(ok => setTimeout(ok, 100)); // the watcher arms
  other.upsertTicket({ id: 'A', source: 'test', title: 'a' });
  for (let i = 0; i < 100 && got.length < 2; i++) await new Promise(ok => setTimeout(ok, 20));
  assert.deepEqual(got.slice(0, 2), [false, true]);
  engineDb.close(); other.close();
  rmSync(dir, { recursive: true, force: true });
});
