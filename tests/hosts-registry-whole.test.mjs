// A host pushed onto the registry is placed, held and released with no edit outside adapters/hosts.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('the core files name no host', () => {
  for (const f of ['controller', 'router', 'needs', 'sheets', 'place']) {
    const src = readFileSync(new URL(`../src/${f}.mjs`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /'(local|remote|burst)'/, f);
  }
});
