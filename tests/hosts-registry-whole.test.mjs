// A host pushed onto the registry is placed, held and released with no edit outside adapters/hosts.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { slotNamedBy, keptHost, limitedKeys, countOf } from '../adapters/hosts.mjs';
import { idleText } from '../src/idle-wait.mjs';
import { whyView } from '../src/slot-reasons.mjs';
import { open } from '../src/db.mjs';
import { seats, cells, markPlace } from '../src/place.mjs';
import { HOSTS, releasePlace, keyHolding } from '../adapters/hosts.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';

const TEST_HOST = { name: 'test host', key: 'spare', place: 'other', order: -1, away: true, has: p => p === 'spare', mark: (db, run) => { db.kv(`${PLACE}${run}`, 'spare'); return true; }, release: (db, run) => db.kvDelete(`${PLACE}${run}`), slots: () => 2 };

test('a host added to the registry is placed, held and released with no other file changed', () => {
  const db = open(':memory:');
  const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['far'] });
  HOSTS.push(TEST_HOST);
  try {
    const seat = seats(db, { remote, total: 5 });
    assert.equal(seat.free.spare, 2);
    const t = { id: 'T-1', job: 'build' };
    assert.equal(seat(t), 'spare', 'placed: the first host of the route order with a free slot');
    assert.equal(seat.free.spare, 1);
    // held: the run's place mark is read by the host's own test
    db.upsertTicket({ id: 'T-1', source: 'test', lane: 'a' });
    assert.equal(markPlace(db, 'spare', 'T-1#1'), true);
    assert.equal(keyHolding(db.kv(`${PLACE}T-1#1`)), 'spare');
    assert.ok(Array.isArray(cells(db).spare));
    // released: the mark goes
    releasePlace(db, 'spare', 'T-1#1');
    assert.equal(db.kv(`${PLACE}T-1#1`), null);
  } finally { HOSTS.pop(); }
});

// The words that mean something else than a host: the tracker 'local', a git 'remote', the 'burst' alarm class, the job watcher's
// 'remote' op, the meter source 'remote' and the slot table's stored word 'local'.
const OTHER_MEANING = {
  'alarm-classes.mjs': /'burst'/, 'api.mjs': /source: 'local'|'cli', 'local'/, 'child.mjs': /'local'/, 'command-place.mjs': /'remote'/, 'config.mjs': /kind === 'local'/,
  'db.mjs': /place === 'local'|\|\| 'local'|name !== 'local'|s === 'local'/, 'engine.mjs': /kind === 'local'/, 'faults.mjs': /local: 'local'/, 'github-kernel.mjs': /\?\? 'local'/,
  'job-watcher.mjs': /op === 'remote'/, 'main-red.mjs': /'local'/, 'meters.mjs': /'remote'/, 'off-tracker.mjs': /'local'/, 'outcomes.mjs': /'local'/, 'runner.mjs': /'local'/,
  'setup.mjs': /'local'|'remote'/, 'spillproof.mjs': /'remote'/, 'stage.mjs': /'local'/, 'status-write.mjs': /'local'/, 'unstick.mjs': /'local'/,
};
test('no src file names a host, but for the words that mean something else', () => {
  const bad = [];
  for (const f of readdirSync(new URL('../src/', import.meta.url)).filter(f => f.endsWith('.mjs'))) {
    readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').split('\n').forEach((l, i) => {
      if (/'(local|remote|burst)'/.test(l) && !(OTHER_MEANING[f] && OTHER_MEANING[f].test(l))) bad.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, []);
});

test('a test host is read as a named slot, counted in the wait text, given a limit and a reason', () => {
  HOSTS.push({ ...TEST_HOST, word: 'the spare machine', count: 'spare-mac', limited: true, names: p => p === 'spare', view: v => v.spare ?? [] });
  try {
    assert.equal(slotNamedBy('spare', new Set()), true);
    assert.equal(slotNamedBy('nowhere', new Set()), false);
    assert.equal(keptHost('spare'), 'spare');
    assert.ok(limitedKeys().includes('spare'));
    assert.equal(countOf('spare'), 'spare-mac');
    assert.match(idleText({ runs: [1], places: ['spare'], oldestMs: 60_000 }, { spare: 2 }), /the spare machine 2/);
    assert.equal(whyView(open(':memory:'), { view: { spare: [null] }, explain: () => ({ text: '' }), remote: null, all: [] }).free.filter(f => f.kind === 'spare').length, 1);
  } finally { HOSTS.pop(); }
});
