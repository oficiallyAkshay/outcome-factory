// Cells from one published image (adapters/agent/railway.mjs, `image` mode): no code is uploaded, the cell's ref is its cell version,
// a cell one version behind still takes runs, an older one takes none and gives back the places paused runs keep on it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { railwayCells } from '../adapters/agent/railway.mjs';
import { burstCells } from '../src/place.mjs';
import { WANT, burstOf } from '../src/burst.mjs';
import { standIn, world, TOKEN, RAILWAY } from './fixtures/railway-stand-in.mjs';

const IMAGE = { name: 'ghcr.io/example/cell', version: 3 };
const provider = (s, image = IMAGE) => railwayCells({ settings: { ...RAILWAY, api: s.url, upMinutes: 10, image }, vaults: ['Builds'], reader: async () => TOKEN, wait: 1 });

test('image settings: the version defaults to cell/VERSION, and upload and image exclude each other', () => {
  assert.ok(Number.isInteger(burstOf({ railway: { ...RAILWAY, image: { name: 'x/y' } } }, 0).railway.image.version));
  assert.throws(() => burstOf({ railway: { ...RAILWAY, image: { name: 'x/y' }, upload: { repo: '.', paths: ['a'] } } }, 0), /upload or image, not both/);
  assert.throws(() => burstOf({ railway: { ...RAILWAY, image: { name: 'x/y', version: 0 } } }, 0), /whole number/);
});

test('a start sets the published image at the wanted version and uploads nothing', async () => {
  const s = await standIn();
  try {
    const { db, burst } = world({ railway: { ...RAILWAY, image: IMAGE } });
    db.kv(WANT, 1);
    await provider(s).tick(db, burst);
    assert.equal(s.ops('cellImage'), 1);
    assert.equal(s.calls.find(c => c.op === 'cellImage').v.image, 'ghcr.io/example/cell:3');
    assert.equal(s.ops('cellDeploy'), 1);
    assert.equal(burstCells(db)[0].ref, '3', 'the cell records the version it runs');
  } finally { await s.close(); }
});

test('one version behind still takes runs; two behind is outdated and gives back a paused run\'s place', async () => {
  const s = await standIn();
  try {
    const { db, burst, tick } = world({ railway: { ...RAILWAY, image: IMAGE } });
    const p = provider(s);
    const save = c => db.kv(`burst:cell:${c.id}`, JSON.stringify(c));
    const cell = (id, ref) => ({ id, state: 'up', url: `https://${id}.example.invalid`, startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null, ref });
    db.kv('burst:image', JSON.stringify({ good: '3', bad: null }));
    s.services.set('c-prev', { status: 'SUCCESS', url: 'c-prev.example.invalid', n: 90 });
    s.services.set('c-old', { status: 'SUCCESS', url: 'c-old.example.invalid', n: 91 });
    save(cell('c-prev', '2')); save(cell('c-old', '1'));
    // a paused run holds a place on each
    for (const [run, at] of [['r-prev', 'c-prev'], ['r-old', 'c-old']]) { db.kv(`place:${run}`, `burst:${at}`); }
    const was = db.run.bind(db);
    db.run = id => id.startsWith('r-') ? { id, state: 'waiting' } : was(id);
    tick(1000);
    await p.tick(db, burst);
    const by = id => JSON.parse(db.kv(`burst:cell:${id}`) ?? 'null');
    assert.equal(!!by('c-prev').older, false, 'the previous version is not outdated');
    assert.equal(by('c-prev').state, 'up', 'and it is kept while its paused run holds a place');
    assert.ok(!by('c-old') || by('c-old').older, 'two behind is outdated (and replaced at once: it is idle)');
    assert.equal(db.kv('place:r-prev'), 'burst:c-prev', 'its paused run keeps its place');
    assert.equal(db.kv('place:r-old'), null, 'the outdated cell gives the place back: the run is placed again');
  } finally { await s.close(); }
});
