// Cells from one published image (adapters/agent/railway.mjs, `image` mode): no code is uploaded, the cell's ref is its cell version,
// a cell one version behind still takes runs, an older one takes none and stops while its runs only wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { railwayCells } from '../adapters/agent/railway.mjs';
import { burstCells } from '../src/place.mjs';
import { WANT, burstOf } from '../src/burst.mjs';
import { standIn, world, TOKEN, RAILWAY } from './fixtures/railway-stand-in.mjs';

const IMAGE = { name: 'ghcr.io/example/cell', version: 3 };
const provider = (s, more = {}) => railwayCells({ settings: { ...RAILWAY, api: s.url, upMinutes: 10, image: IMAGE, ...more }, vaults: ['Builds'], reader: async () => TOKEN, wait: 1 });

test('image settings: the version defaults to cell/VERSION, and upload and image exclude each other', () => {
  const version = v => burstOf({ railway: { ...RAILWAY, image: { name: 'x/y', ...(v !== undefined && { version: v }) } } }, 0).railway.image.version;
  assert.match(version(), /^\d+\.\d+\.\d+$/);
  assert.deepEqual([version(5), version('5'), version('5.1.0')], ['5', '5', '5.1.0'], 'an image from before 5.1.0 keeps its plain number, to go back to');
  for (const bad of ['5.1', 'v5.1.0', '5.1.0-x', 'latest', '', true]) assert.throws(() => version(bad), /a version like 5\.1\.0/);
  assert.throws(() => burstOf({ railway: { ...RAILWAY, image: { name: 'x/y' }, upload: { repo: '.', paths: ['a'] } } }, 0), /upload or image, not both/);
  assert.throws(() => burstOf({ railway: { ...RAILWAY, image: { name: 'x/y', version: 0 } } }, 0), /a version like 5\.1\.0/);
});

test('a start sets the published image at the wanted version and uploads nothing', async () => {
  const s = await standIn();
  try {
    const { db, burst } = world({ railway: { ...RAILWAY, image: IMAGE } });
    db.kv(WANT, 1);
    await provider(s).tick(db, burst);
    assert.equal(s.ops('cellImage'), 1);
    assert.equal(s.calls.find(c => c.op === 'cellImage').v.image, 'ghcr.io/example/cell:3');
    assert.equal(s.calls.find(c => c.op === 'cellImage').v.id, 'svc-template', 'the template names the image; the copy takes it');
    assert.ok(s.calls.findIndex(c => c.op === 'cellImage') < s.calls.findIndex(c => c.op === 'cellStart'));
    assert.equal(burstCells(db)[0].ref, '3', 'the cell records the version it runs');
  } finally { await s.close(); }
});

test('one version behind still takes runs; two behind is outdated and is replaced while its run only waits', async () => {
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
    assert.ok(by('c-old')?.state !== 'up', 'the outdated cell stops, so its run is placed again');
  } finally { await s.close(); }
});

test('a cell takes runs by the first part of its version; any other version is replaced, a quarter of the cells at a time, and its run starts again', async () => {
  const s = await standIn();
  try {
    const image = { name: IMAGE.name, version: '5.1.1' };
    const { db, burst, tick } = world({ cells: 8, maxCells: 8, railway: { ...RAILWAY, image } });
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url, upMinutes: 10, image }, finish: ['paid'], vaults: ['Builds'], reader: async () => TOKEN, wait: 1 });
    db.upsertTicket({ id: 'T-paid', source: 'test', job: 'build', intent: 'open', repo: 'paid' });
    db.upsertTicket({ id: 'T-web', source: 'test', job: 'build', intent: 'open', repo: 'web' });
    const run = db.run.bind(db);
    db.run = id => id?.startsWith('r-') ? { id, state: 'running', ticket: id === 'r-e' ? 'T-paid' : 'T-web' } : run(id);
    const cut = () => db.raw.prepare("SELECT payload FROM events WHERE type = 'cancel'").all().map(e => JSON.parse(e.payload)).map(e => { assert.equal(e.cause, 'restart'); return e.run.slice(2); }).sort();
    const refs = { a: '5', b: '5.1.0', c: '5.1.0', d: '4', e: '4.9.2', f: '5.1.1', g: '3', h: '5.1.0' };
    db.kv('burst:image', JSON.stringify({ good: '5.1.0', bad: null }));
    for (const [id, ref] of Object.entries(refs)) {
      s.services.set(id, { status: 'SUCCESS', url: `${id}.example.invalid`, n: 90 });
      db.kv(`burst:cell:${id}`, JSON.stringify({ id, state: 'up', url: `https://${id}.example.invalid`, startedAt: db.now(), upAt: db.now(), idleSince: null, run: `r-${id}`, ref }));
      db.kv(`place:r-${id}`, `burst:${id}`);
    }
    let busy = Object.keys(refs);
    const was = db.runsIn.bind(db);
    db.runsIn = state => state === 'running' ? busy.map(id => ({ id: `r-${id}` })) : was(state);
    const closed = () => burstCells(db).filter(c => c.older).map(c => c.id).sort();
    tick(1000);
    await p.tick(db, burst);
    assert.deepEqual(closed(), ['g'], 'no cell came up on 5.1.1 yet: only the one two behind takes none');
    db.kv('burst:image', JSON.stringify({ good: '5.1.1', bad: null }));
    tick(30_000);
    await p.tick(db, burst);
    const first = closed();
    assert.equal(first.length, 2, 'a quarter of 8, with the one two behind');
    assert.deepEqual(cut(), first, 'the runs on the closed cells start again, each asked once');
    assert.ok(first.includes('g') && !first.includes('f'));
    tick(30_000);
    await p.tick(db, burst);
    assert.deepEqual(closed(), first, 'the same ones until they are gone');
    assert.deepEqual(cut(), first);
    assert.ok(burstCells(db).every(c => c.state === 'up'), 'a cell stops only when its run has left it');
    busy = busy.filter(id => !first.includes(id));
    for (const id of first) db.kvDelete(`place:r-${id}`);
    tick(30_000);
    await p.tick(db, burst);
    tick(30_000);
    await p.tick(db, burst);
    assert.ok(first.every(id => burstCells(db).find(c => c.id === id)?.state !== 'up'), 'free, they are stopped');
    assert.ok(closed().some(id => !first.includes(id) && id !== 'f'), 'and the next ones follow');
    for (let i = 0; i < 6; i++) {
      busy = busy.filter(id => !cut().includes(id));
      for (const id of cut()) db.kvDelete(`place:r-${id}`);
      tick(30_000);
      await p.tick(db, burst);
    }
    assert.deepEqual(cut(), ['a', 'b', 'c', 'd', 'g', 'h'], 'all but the wanted version and the run whose work must not be cut');
    assert.equal(burstCells(db).find(c => c.id === 'e').state, 'up');
  } finally { await s.close(); }
});

test('an audit on an older cell runs to its end and the cell is then replaced; a build on it starts again', async () => {
  const s = await standIn();
  try {
    const image = { name: IMAGE.name, version: '5.1.1' };
    const { db, burst, tick } = world({ cells: 4, maxCells: 4, railway: { ...RAILWAY, image } });
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url, upMinutes: 10, image }, vaults: ['Builds'], reader: async () => TOKEN, wait: 1 });
    for (const id of ['T-audit', 'T-build']) db.upsertTicket({ id, source: 'test', job: id === 'T-audit' ? 'audit' : 'build', intent: 'open', repo: 'web' });
    const run = db.run.bind(db);
    db.run = id => id?.startsWith('r-') ? { id, state: 'running', job: id === 'r-a' ? 'audit' : 'build', ticket: id === 'r-a' ? 'T-audit' : 'T-build' } : run(id);
    db.kv('burst:image', JSON.stringify({ good: '5.1.1', bad: null }));
    for (const id of ['a', 'b']) {
      s.services.set(id, { status: 'SUCCESS', url: `${id}.example.invalid`, n: 90 });
      db.kv(`burst:cell:${id}`, JSON.stringify({ id, state: 'up', url: `https://${id}.example.invalid`, startedAt: db.now(), upAt: db.now(), idleSince: null, run: `r-${id}`, ref: '5.1.0' }));
      db.kv(`place:r-${id}`, `burst:${id}`);
    }
    let busy = ['a', 'b'];
    const was = db.runsIn.bind(db);
    db.runsIn = state => state === 'running' ? busy.map(id => ({ id: `r-${id}` })) : was(state);
    const cuts = () => db.raw.prepare("SELECT payload FROM events WHERE type = 'cancel'").all().map(e => JSON.parse(e.payload).run);
    for (let i = 0; i < 3; i++) { tick(30_000); await p.tick(db, burst); }
    assert.deepEqual(cuts(), ['r-b'], 'the build starts again; the audit is never withdrawn');
    const a = () => burstCells(db).find(c => c.id === 'a');
    assert.equal(a().state, 'up');
    assert.equal(a().older, true, 'its cell takes no other new run');
    busy = [];
    db.kvDelete('place:r-a');
    for (let i = 0; i < 3; i++) { tick(30_000); await p.tick(db, burst); }
    assert.notEqual(a()?.state, 'up', 'once the audit is over the cell is replaced');
  } finally { await s.close(); }
});

test('with no work asking for a cell, one cell still starts on a new version, and the others follow it', async () => {
  const s = await standIn();
  try {
    const { db, burst, tick } = world({ cells: 8, maxCells: 8, railway: { ...RAILWAY, image: IMAGE } });
    const p = provider(s);
    db.kv('burst:image', JSON.stringify({ good: '2', bad: null }));
    s.services.set('c-prev', { status: 'SUCCESS', url: 'c-prev.example.invalid', n: 90 });
    db.kv('burst:cell:c-prev', JSON.stringify({ id: 'c-prev', state: 'up', url: 'https://c-prev.example.invalid', startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null, ref: '2' }));
    db.kv('place:r-prev', 'burst:c-prev'); // a waiting run keeps its place, so the old cell is not stopped as idle
    const was = db.run.bind(db);
    db.run = id => id === 'r-prev' ? { id, state: 'waiting' } : was(id);
    tick(1000);
    await p.tick(db, burst);
    assert.equal(s.ops('cellStart'), 1, 'no run waits for a cell, and one starts on the new version');
    assert.equal(burstCells(db).find(c => c.id === 'c-prev').state, 'up', 'the old one works until the new one is up');
    for (let i = 0; i < 4; i++) { tick(30_000); await p.tick(db, burst); }
    assert.equal(s.ops('cellStart'), 1, 'one only');
    assert.notEqual(burstCells(db).find(c => c.id === 'c-prev')?.state, 'up', 'the new one came up, so the old one is replaced');
  } finally { await s.close(); }
});

test('a move to another project: old cells finish and stop where they are, new ones start in the new project', async () => {
  const s = await standIn();
  try {
    const was = { project: 'proj-0', environment: 'env-0', service: 'svc-old-template' };
    s.was = was;
    const { db, burst, tick } = world({ railway: { ...RAILWAY, image: IMAGE, was } });
    const p = provider(s, { was });
    db.kv('burst:image', JSON.stringify({ good: 'a'.repeat(40), bad: null }));
    for (const id of ['c-busy', 'c-idle']) {
      s.services.set(id, { status: 'SUCCESS', url: `${id}.example.invalid`, n: 90, was: true });
      db.kv(`burst:cell:${id}`, JSON.stringify({ id, state: 'up', url: `https://${id}.example.invalid`, startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null, ref: 'a'.repeat(40) }));
    }
    db.kv('place:r-busy', 'burst:c-busy');
    const runs = db.runsIn.bind(db), run = db.run.bind(db);
    db.runsIn = (...a) => a[0] === 'running' ? [{ id: 'r-busy', state: 'running' }] : runs(...a);
    db.run = id => id === 'r-busy' ? { id, state: 'running' } : run(id);
    db.kv(WANT, 1);
    for (let i = 0; i < 4; i++) { tick(61_000); await p.tick(db, burst); }
    const cells = burstCells(db), by = id => cells.find(c => c.id === id);
    assert.equal(by('c-busy')?.state, 'up', 'a busy cell of the old project goes on');
    assert.ok(!by('c-idle') && !s.services.has('c-idle'), 'an idle one stops');
    const env = (op, id) => new Set(s.calls.filter(c => c.op === op && c.v.id === id).map(c => c.v.environment));
    assert.deepEqual([env('cellHealth', 'c-busy'), env('cellStop', 'c-idle')], [new Set(['env-0']), new Set(['env-0'])]);
    const fresh = cells.filter(c => c.ref === '3');
    assert.ok(fresh.length && fresh.every(c => c.state === 'up'), 'the new cell is up');
    assert.deepEqual(new Set(s.calls.filter(c => c.op === 'cellStart').map(c => c.v.environment)), new Set(['env-1']));
    assert.ok(!s.calls.some(c => c.op === 'cellStop' && /template/.test(c.v.id)), 'no cell service is ever stopped');
  } finally { await s.close(); }
});

test('the image holds no Pool Shark, and the workflow gives every version the Dockerfile asks for', () => {
  const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const docker = read('cell/Dockerfile').replace(/^#.*$/gm, ''), workflow = read('.github/workflows/cell-image.yml');
  assert.doesNotMatch(docker, /POOLSHARK_COMMIT|\/opt\/poolshark|install[^\n]*poolshark/);
  assert.match(docker, /^ENV .*CELL_POOLSHARK_REPO=\$\{POOLSHARK_REPO\}/m, 'the receiver gets the name of the repository');
  const asked = [...docker.matchAll(/^ARG (\w+)/gm)].map(m => m[1]).sort();
  const given = [...workflow.slice(workflow.indexOf('build-args:')).matchAll(/^\s+([A-Z][A-Z0-9_]+)=/gm)].map(m => m[1]).sort();
  assert.deepEqual(given, asked);
});

test('the workflow starts the built image and gets a health answer before any tag is pushed', () => {
  const wf = readFileSync(new URL('../.github/workflows/cell-image.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(wf, /push: true/, 'the build step publishes nothing');
  const start = wf.indexOf('Start the image and ask /health'), publish = wf.indexOf('docker push');
  assert.ok(start > 0 && publish > start, 'the health step comes before the push');
  assert.match(wf, /CELL_TOKEN=made-up-token/);
  assert.match(wf, /CELL_SPILLPROOF_LIST_COMMAND='echo word'/);
  assert.match(wf, /docker logs --tail 80 cell-check[^\n]*\n\s+exit 1/, 'a failure prints the last log lines and fails');
  assert.match(wf, /pull_request:/, 'a pull request that changes the image runs the same step');
});
