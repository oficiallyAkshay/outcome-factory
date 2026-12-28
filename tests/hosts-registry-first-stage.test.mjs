// The three hosts (the engine Mac, the other Mac, Railway cells) are named once, in adapters/hosts.mjs. The free-slot count of
// src/place.mjs seats loops over that registry, so a new kind of host is one new entry and no edit of the count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { seats } from '../src/place.mjs';
import { HOSTS, freeSlots } from '../adapters/hosts.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';

test('the registry names each host once, with its place and its slot count', () => {
  assert.deepEqual(HOSTS.map(h => h.key), ['local', 'remote', 'burst']);
  assert.deepEqual(HOSTS.map(h => h.place), ['here', 'other', 'cells']);
  assert.equal(new Set(HOSTS.map(h => h.name)).size, 3);
  for (const h of HOSTS) assert.equal(typeof h.slots, 'function');
});

test('freeSlots counts each host from the runs it holds, its limit and its heat cap', () => {
  const remote = { slots: 4 };
  const used = { local: [1], remote: [1, 2], burst: [] };
  const got = freeSlots({ remote, total: 10, used, caps: { remote: 3 }, limit: (_k, n) => n, freeCells: () => [{}, {}] });
  assert.deepEqual(got, { local: 5, remote: 1, burst: 2 });
});

test('a host added to the registry shows in the free count with no edit of the count', () => {
  const extra = { name: 'test host', key: 'extra', place: 'here', slots: () => 7 };
  HOSTS.push(extra);
  try {
    assert.equal(freeSlots({ remote: { slots: 1 }, total: 3, used: { local: [], remote: [] }, caps: {}, limit: (_k, n) => n, freeCells: () => [] }).extra, 7);
  } finally { HOSTS.pop(); }
});

test('seats gives the registry counts as its free places', () => {
  const db = open(':memory:');
  const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['far'] });
  const seat = seats(db, { remote, total: 5 });
  assert.deepEqual(seat.free, { local: 3, remote: 2, burst: 0 });
});

test('src holds no host branch of its own for the free-slot count', () => {
  const src = readFileSync(new URL('../src/place.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /const free = \{ remote:/);
});
