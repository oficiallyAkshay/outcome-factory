// A work stream graph's layout: display-only data in the engine's database, read whole and written one item at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createController } from '../src/controller.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { schedule, ideal, board } from '../src/router.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { pullAndTick } from '../src/intake.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const LANES = [{ id: 'main', catchAll: true, slots: 2 }];
async function serve(db) {
  const srv = createApi(db, { lanes: LANES }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}
const send = (base, method, path, body) => fetch(`${base}/api/streams/main/layout${path}`,
  { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const read = async base => (await fetch(`${base}/api/streams/main/layout`)).json();

const CARD = { x: 10, y: 20, w: 200, h: 80 };
const FRAME = { title: 'Launch', x: 0, y: 0, w: 400, h: 300, members: ['G-1'] };
const NOTE = { text: 'waits on the logo', w: 160, h: 40 };

test('positions, frames, notes and sizes are read back unchanged after the engine restarts', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'of-layout-')), 'of.db');
  let db = open(path);
  let { srv, base } = await serve(db);
  try {
    for (const [p, b] of [['/cards/G-1', CARD], ['/cards/G-2', { x: 500, y: 0, w: 120.5, h: 60 }], ['/frames/f1', FRAME], ['/notes/G-1', NOTE]])
      assert.equal((await send(base, 'PUT', p, b)).status, 200, p);
  } finally { await new Promise(r => srv.close(r)); db.close(); }
  db = open(path);
  ({ srv, base } = await serve(db));
  try {
    assert.deepEqual(await read(base), { stream: 'main', cards: { 'G-1': CARD, 'G-2': { x: 500, y: 0, w: 120.5, h: 60 } }, frames: { f1: { ...FRAME, size: 'M' } }, notes: { 'G-1': { ...NOTE, size: 'M' } } });
    assert.equal((await send(base, 'DELETE', '/notes/G-1')).status, 200);
    assert.deepEqual((await read(base)).notes, {});
  } finally { await new Promise(r => srv.close(r)); db.close(); }
});

test('two clients writing different items both keep theirs; two writes to one item keep the last', async () => {
  const db = open();
  const { srv, base } = await serve(db);
  try {
    const [a, b] = await Promise.all([send(base, 'PUT', '/cards/G-1', CARD), send(base, 'PUT', '/cards/G-2', { ...CARD, x: 600 })]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.equal((await send(base, 'PUT', '/notes/G-1', { ...NOTE, text: 'first' })).status, 200);
    assert.equal((await send(base, 'PUT', '/notes/G-1', { ...NOTE, text: 'second' })).status, 200);
    const got = await read(base);
    assert.deepEqual(got.cards, { 'G-1': CARD, 'G-2': { ...CARD, x: 600 } });
    assert.deepEqual(got.notes, { 'G-1': { ...NOTE, text: 'second', size: 'M' } });
  } finally { srv.close(); }
});

test('each frame-rule break is refused with the stored layout, and nothing is written', async () => {
  const db = open();
  const { srv, base } = await serve(db);
  try {
    assert.equal((await send(base, 'PUT', '/cards/G-1', CARD)).status, 200);
    assert.equal((await send(base, 'PUT', '/frames/f1', FRAME)).status, 200);
    const stored = await read(base);
    const breaks = [
      ['overlap', '/frames/f2', { title: 'B', x: 300, y: 200, w: 300, h: 300, members: [] }],
      ['two_frames', '/frames/f2', { title: 'B', x: 1000, y: 0, w: 400, h: 300, members: ['G-1'] }],
      ['too_small', '/frames/f1', { ...FRAME, w: 150 }],
      ['too_small', '/cards/G-1', { ...CARD, h: 400 }],
      ['note_too_long', '/notes/G-1', { ...NOTE, text: 'x'.repeat(81) }],
    ];
    for (const [rule, p, b] of breaks) {
      const r = await send(base, 'PUT', p, b);
      const e = await r.json();
      assert.equal(r.status, 409, `${rule}: ${JSON.stringify(e)}`);
      assert.equal(e.code, 'layout_refused');
      assert.deepEqual(e.details.problems.map(x => x.rule), [rule]);
      const { stream, ...layout } = stored;
      assert.deepEqual(e.details.layout, layout, 'the refusal carries the layout to reload');
    }
    assert.deepEqual(await read(base), stored);
    assert.equal((await send(base, 'PUT', '/notes/G-1', { ...NOTE, text: 'x'.repeat(80) })).status, 200, 'a note of 80 characters is kept');
    assert.equal((await send(base, 'PUT', '/cards/G-1', { x: 1 })).status, 400, 'a card with fields missing is a 400');
    assert.equal((await send(base, 'PUT', '/pins/G-1', CARD)).status, 400, 'an unknown kind is a 400');
    assert.equal((await fetch(`${base}/api/streams/nope/layout`)).status, 404, 'an unknown work stream is a 404');
  } finally { srv.close(); }
});

test('a header note (stream:<n>) holds 4,000 characters with new lines, a card note stays at 80', async () => {
  const db = open();
  const { srv, base } = await serve(db);
  try {
    const text = ('line one\n\n# two **bold**\n'.repeat(400)).slice(0, 4000);
    assert.equal([...text].length, 4000);
    assert.equal((await send(base, 'PUT', '/notes/stream:main', { ...NOTE, text })).status, 200, 'a header note of 4000 characters is kept');
    assert.equal((await read(base)).notes['stream:main'].text, text, 'it reads back unchanged, new lines kept');
    const r = await send(base, 'PUT', '/notes/stream:main', { ...NOTE, text: text + 'x' });
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /4001 characters; at most 4000/);
    const c = await send(base, 'PUT', '/notes/G-1', { ...NOTE, text: 'x'.repeat(81) });
    assert.equal(c.status, 409);
    assert.match((await c.json()).error, /at most 80/);
  } finally { srv.close(); }
});

test('an open stream gets a layout event naming the work stream within 2 seconds of each accepted write or delete, and none for a refused one', async () => {
  const db = open();
  const { srv, base } = await serve(db);
  const ac = new AbortController();
  try {
    const reader = (await fetch(`${base}/api/stream`, { signal: ac.signal })).body.getReader();
    const seen = [];
    let buf = '';
    const until = async (ok, ms = 2000) => {
      const end = Date.now() + ms;
      while (!ok()) {
        const left = end - Date.now();
        assert.ok(left > 0, `no layout event within ${ms} ms; saw ${JSON.stringify(seen)}`);
        let cut;
        const got = await Promise.race([reader.read(), new Promise(r => { cut = setTimeout(r, left, null); })]);
        clearTimeout(cut);
        if (!got || got.done) continue;
        buf += new TextDecoder().decode(got.value);
        const parts = buf.split('\n\n'); buf = parts.pop();
        for (const p of parts) {
          const ev = /^event: (.+)$/m.exec(p)?.[1];
          if (ev) seen.push({ event: ev, id: Number(/^id: (\d+)$/m.exec(p)?.[1]), data: JSON.parse(/^data: (.+)$/m.exec(p)[1]) });
        }
      }
    };
    const layouts = () => seen.filter(e => e.event === 'layout');
    assert.equal((await send(base, 'PUT', '/cards/G-1', CARD)).status, 200);
    await until(() => layouts().length === 1);
    assert.equal(layouts()[0].data.stream, 'main');
    assert.equal(layouts()[0].data.change, layouts()[0].id, 'the event carries its change number');
    assert.equal((await send(base, 'PUT', '/cards/G-1', { ...CARD, h: -1 })).status, 400);
    assert.equal((await send(base, 'PUT', '/frames/f1', { ...FRAME, w: 50 })).status, 409);
    assert.equal((await send(base, 'DELETE', '/cards/G-1')).status, 200);
    await until(() => layouts().length === 2);
    assert.equal(layouts()[1].data.stream, 'main');
    assert.ok(layouts()[1].id > layouts()[0].id, 'ids keep rising');
    assert.equal(layouts().length, 2, 'a refused write sends no layout event');
  } finally { ac.abort(); srv.close(); }
});

test('a frame and a note keep a text size of S, M, L or XL, a missing size reads as M, and any other size is a 400', async () => {
  const db = open();
  const { srv, base } = await serve(db);
  try {
    for (const size of ['S', 'M', 'L', 'XL']) {
      const f = await send(base, 'PUT', '/frames/f1', { ...FRAME, size });
      assert.equal(f.status, 200, size);
      assert.equal((await f.json()).frames.f1.size, size, 'the write answers the stored size');
      assert.equal((await send(base, 'PUT', '/notes/G-1', { ...NOTE, size })).status, 200, size);
      const got = await read(base);
      assert.deepEqual([got.frames.f1, got.notes['G-1']], [{ ...FRAME, size }, { ...NOTE, size }], size);
    }
    assert.equal((await send(base, 'PUT', '/frames/f1', FRAME)).status, 200);
    assert.equal((await read(base)).frames.f1.size, 'M', 'a frame with no size reads as M');
    const stored = await read(base);
    for (const [p, b] of [['/frames/f1', { ...FRAME, size: 'XXL' }], ['/notes/G-1', { ...NOTE, size: 's' }], ['/notes/G-1', { ...NOTE, size: 2 }], ['/notes/G-1', { ...NOTE, size: null }]]) {
      const r = await send(base, 'PUT', p, b);
      const e = await r.json();
      assert.equal(r.status, 400, `${p} ${JSON.stringify(b.size)}: ${JSON.stringify(e)}`);
      assert.ok(e.details.every(d => d.startsWith('$.size')), JSON.stringify(e.details));
    }
    assert.equal((await send(base, 'PUT', '/cards/G-1', { ...CARD, size: 'L' })).status, 400, 'a card has no text size');
    assert.deepEqual(await read(base), stored, 'a refused size writes nothing');
  } finally { srv.close(); }
});

// Two databases with the same tickets; only one gets a layout. The run order, the plans and every tracker call come out the same.
test('the planner, the router and the tracker sync give the same run order, plans and tracker data after a layout edit', async () => {
  const seed = db => {
    db.upsertTicket({ id: 'G-1', source: 'local', job: 'review', repo: 'app', intent: 'open', title: 'Goal' });
    db.upsertTicket({ id: 'G-1-1', source: 'local', job: 'build', parent: 'G-1', outcome: 'G-1', intent: 'open', title: 'A' });
    db.upsertTicket({ id: 'G-1-2', source: 'local', job: 'build', parent: 'G-1', outcome: 'G-1', blockers: ['G-1-1'], intent: 'open', title: 'B' });
    db.upsertTicket({ id: 'H-1', source: 'local', job: 'build', repo: 'web', intent: 'open', title: 'Other', rank: 2 });
    return db;
  };
  const L = layoutOf(LANES, 2);
  const picks = xs => xs.map(p => [p.lane, p.ticket.id]);
  const routes = db => { const B = board(db, L); return db.tickets().map(t => [t.id, B.route(t)?.id ?? null]); };
  const strip = db => db.tickets().map(({ updated, change, created, ...t }) => t); // times of the write, which differ between the two boards
  const look = async (db, edit) => {
    const calls = [];
    // The local board's tracker, each call recorded; its push records the tickets it would write to the tracker.
    const real = { ...local({ db }), push: async d => strip(d) };
    const tracker = Object.fromEntries(Object.entries(real).map(([k, v]) => [k, typeof v !== 'function' ? v
      : async (...a) => { const out = await v(...a); calls.push([k, k === 'push' ? out : a.filter(x => x !== db)]); return out; }]));
    const ctl = createController(db, { lanes: LANES, slots: 2, paused: true, adapters: { tracker } });
    const sync = async () => { await pullAndTick({ cfg: { paused: false }, db, adapters: { tracker }, ctl }, { warn: () => {} }); await ctl.settle(); };
    const now = () => ({ order: picks(schedule(db, L)), ideal: picks(ideal(db, L)), route: routes(db) });
    await sync();
    const before = now();
    if (edit) {
      const { srv, base } = await serve(db);
      try {
        for (const [p, b] of [['/cards/G-1', CARD], ['/cards/H-1', { ...CARD, x: 900 }], ['/frames/f1', FRAME], ['/notes/G-1', NOTE]])
          assert.equal((await send(base, 'PUT', p, b)).status, 200);
      } finally { srv.close(); }
    }
    const after = now();
    await sync();
    return { before, after, synced: now(), calls, tickets: strip(db) };
  };
  const plain = await look(seed(open()), false);
  const edited = await look(seed(open()), true);
  assert.ok(plain.before.order.length > 0, 'the plan picks work');
  assert.deepEqual(edited.after, edited.before, 'the edit changes no run order, plan or route');
  assert.deepEqual(edited.after, plain.after);
  assert.deepEqual(edited.synced, plain.synced);
  assert.deepEqual(plain.calls.map(c => c[0]), ['pull', 'push', 'pull', 'push'], 'each sync pulls from and pushes to the tracker');
  assert.deepEqual(edited.calls, plain.calls);
  assert.deepEqual(edited.tickets, plain.tickets);
  // And by the code: no planner, router, controller or tracker file reads the layout.
  const files = ['src/router.mjs', 'src/planner.mjs', 'src/controller.mjs', ...readdirSync(join(root, 'adapters/tracker')).filter(f => f.endsWith('.mjs')).map(f => `adapters/tracker/${f}`)];
  for (const f of files) assert.doesNotMatch(readFileSync(join(root, f), 'utf8'), /\blayout\(|FROM layout|layout\.mjs/, f);
});
