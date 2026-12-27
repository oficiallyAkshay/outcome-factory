// The one limiter (src/limiter.mjs): a leaf of the kernel, paced by a row of settings for each service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { hold, settle, SERVICES } from '../src/limiter.mjs';

const mk = () => { let t = 1_000_000_000_000; const db = open(':memory:', { now: () => t }); return { db, at: ms => { t += ms; }, now: () => t }; };

test('a made-up second service added as a row alone is paced, capped and recorded', () => {
  const rows = { ...SERVICES, toyhub: { perMinute: 2, perHour: 100, slow: { 'post.new': { gap: 5_000, max: 20_000 } }, wait: { first: 60_000, max: 240_000 } } };
  const f = mk(), go = (run, kind = 'post.new') => hold(f.db, 'toyhub', kind, run, { rows });
  assert.equal(go('a'), null, 'the first goes at once');
  const b = go('b');
  assert.deepEqual([b.kind, b.at], ['pace', f.now() + 5_000], 'the slow kind goes one gap apart');
  assert.equal(go('b').at, b.at, 'a run keeps its turn');
  f.at(5_000);
  assert.equal(go('b'), null);
  // two turns went in this minute: the cap holds the third of any kind, though the kind has no pace of its own
  const c = go('c', 'note.edit');
  assert.equal(c.kind, 'pace');
  assert.ok(c.at - f.now() > 50_000 && c.at - f.now() <= 60_000, 'the cap of a minute holds it');
  // a refusal sets the service's own wait and slows its kind
  const h = settle(f.db, 'toyhub', 'post.new', 'a', 'refused', { rows });
  assert.equal(h.at, f.now() + 60_000);
  assert.equal(settle(f.db, 'toyhub', 'post.new', 'a', 'refused', { rows }).at, h.at, 'a late refusal changes nothing');
  assert.equal(hold(f.db, 'github', 'pr.new', 'x'), null, 'another service is not held');
  const events = f.db.limitLogs({ service: 'toyhub' }).map(x => `${x.kind}:${x.event}`);
  assert.deepEqual(events, ['post.new:turn', 'post.new:turn', 'post.new:refusal', 'post.new:refusal']);
  assert.ok(f.db.limitLogs({ service: 'toyhub' }).every(x => Number.isInteger(x.at)));
});

test('a turn, a pass and a refusal are on record with their kind and time', () => {
  const f = mk();
  hold(f.db, 'github', 'pr.new', 'r1');
  settle(f.db, 'github', 'pr.new', 'r1', 'pass');
  hold(f.db, 'github', 'pr.new', 'r2');
  f.at(1000);
  settle(f.db, 'github', 'pr.new', 'r2', 'refused');
  const log = f.db.limitLogs({ service: 'github' });
  assert.deepEqual(log.map(x => [x.kind, x.event]), [['pr.new', 'turn'], ['pr.new', 'pass'], ['pr.new', 'refusal']]);
  assert.equal(log[2].at - log[0].at, 1000);
  assert.deepEqual(f.db.limitLogs({ event: 'pass' }).length, 1);
});

test('an unknown service has no row, so it is refused, never let through unpaced', () => {
  assert.throws(() => hold(mk().db, 'nowhere', 'x', 'r'), /No limiter row/);
});

test('the limiter imports no engine file but the time and key-reader leaves', () => {
  const text = readFileSync(new URL('../src/limiter.mjs', import.meta.url), 'utf8');
  const from = [...text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;\n]*?\bfrom\s+['"]([^'"]+)['"]/g)].map(m => m[1]);
  const dyn = [...text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
  const bare = [...text.matchAll(/(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g)].map(m => m[1]);
  const all = [...from, ...dyn, ...bare, ...[...text.matchAll(/require\(\s*['"]([^'"]+)['"]/g)].map(m => m[1])];
  assert.deepEqual(all.filter(s => !s.startsWith('node:') && s !== './time.mjs' && s !== './kv-json.mjs'), [], 'only node: modules and the two leaves');
});

test('a job that makes many writes goes behind the others, later each time, and is never refused', () => {
  const rows = { toyhub: { perMinute: 1000, perHour: 10_000, wait: { first: 60_000, max: 240_000 }, crowd: { after: 3, step: 1_000, max: 5_000 } } };
  const f = mk(), go = key => hold(f.db, 'toyhub', 'issue.create', key, { rows });
  for (let i = 0; i < 3; i++) assert.equal(go(`job:big:${i}`), null, 'the first turns of a job go at once');
  const waits = [];
  for (let i = 3; i < 9; i++) { const h = go(`job:big:${i}`); waits.push(h.at - f.now()); assert.equal(h.kind, 'pace', 'later, never refused'); }
  assert.deepEqual(waits, [1000, 2000, 3000, 4000, 5000, 5000], 'each turn waits one step more, up to the cap');
  assert.equal(go('job:small:1'), null, 'another job is not held behind it');
  assert.equal(go('engine:pr'), null, 'a key that is no job is never crowded');
});

test('with the hour nearly used, a merge gets a turn before an earlier branch delete, and a low write waits at most an hour', () => {
  const f = mk(), go = (run, kind) => hold(f.db, 'github', kind, run);
  for (let i = 0; i < SERVICES.github.perHour; i++) { assert.equal(go(`fill${i}`, 'status'), null); f.at(1000); }
  // the hour is full: the next turns wait for it to run out
  const del = go('del', 'branch.delete');
  assert.equal(del?.kind, 'pace');
  f.at(1000);
  const merge = go('merge', 'pr.merge');
  assert.ok(merge.at < go('del', 'branch.delete').at, 'the merge goes first');
  // a low write is never put off past an hour by a stream of merges
  let last = go('del', 'branch.delete').at;
  for (let i = 0; i < 30; i++) { f.at(60_000); go(`m${i}`, 'pr.merge'); last = go('del', 'branch.delete').at; }
  assert.ok(last - f.now() <= 60 * 60_000, 'the low write waits at most an hour');
});
