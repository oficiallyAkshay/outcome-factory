// The trials of the light window and the hidden window: both are in the trial file with the shape of "changes", run on a copy of the
// board, switch on only after a pass, and give live readings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { trialGuard, CHANGES } from '../src/trial.mjs';
import { runLightWindowTrial, runSleepTrial, liveReading, windowTrialAtStart, sleepLook } from '../src/trial-window.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'trial-window-')), file = join(dir, 'trial.json');
  writeFileSync(join(dir, 'board.db'), '');
  return { dir, file, db: join(dir, 'board.db'), g: trialGuard({ file, root }) };
}

test('the trial file holds a light-window and a sleep entry, each off with a record, an override and readings', () => {
  const { dir, file, g } = setup();
  try {
    assert.ok(CHANGES.includes('light-window') && CHANGES.includes('sleep'));
    g.register();
    const s = JSON.parse(readFileSync(file, 'utf8'));
    for (const k of ['light-window', 'sleep']) assert.deepEqual(s[k], { on: false, record: null, override: null, readings: [] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const [name, run] of [['light-window', runLightWindowTrial], ['sleep', runSleepTrial]]) {
  test(`${name}: a trial on a copy passes, switches on, and the owner's off holds`, async () => {
    const { dir, db, g } = setup();
    try {
      const { record, on } = await run({ guard: g, dbFile: db });
      assert.equal(record.result, 'passed', JSON.stringify(record.steps)); assert.equal(on, true); assert.ok(record.checks >= 1);
      if (name === 'light-window') assert.ok(record.steps[0].short >= 2, 'closed tickets were read short');
      assert.equal(g.active(name), true);
      g.override(name, 'off'); assert.equal(g.active(name), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('a live reading is added for each look, only while the change is on', async () => {
  const { dir, db, g } = setup();
  try {
    assert.equal(await liveReading(g, 'light-window', 'http://127.0.0.1:1', 't'), null);
    await runLightWindowTrial({ guard: g, dbFile: db });
    const n = JSON.parse(readFileSync(join(dir, 'trial.json'), 'utf8'))['light-window'].readings.length;
    await liveReading(g, 'light-window', 'http://127.0.0.1:1', 't'); // nothing listens: a false reading, never a throw
    const r = JSON.parse(readFileSync(join(dir, 'trial.json'), 'utf8'))['light-window'].readings;
    assert.equal(r.length, n + 1); assert.equal(r.at(-1).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the start gives the live file a sleep section that holds across a restart, and an owner off is kept', async () => {
  const { dir, file, db, g } = setup();
  try {
    writeFileSync(file, JSON.stringify({ jobs: { on: false, record: null, override: null, readings: [] } }));
    assert.equal(await windowTrialAtStart({ guard: g, dbFile: db }), 'new');
    let s = JSON.parse(readFileSync(file, 'utf8')).sleep;
    assert.deepEqual(Object.keys(s).sort(), ['on', 'override', 'readings', 'record']);
    assert.equal(s.on, true); assert.equal(s.readings.length, 1);
    for (const k of ['ok', 'detail', 'at']) assert.ok(k in s.readings[0]);
    const again = trialGuard({ file, root }); // a restart: the section and its readings are as they were, and no second trial runs
    assert.equal(await windowTrialAtStart({ guard: again, dbFile: db }), 'new');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).sleep.readings.length, 1);
    again.override('sleep', 'off');
    assert.equal(await windowTrialAtStart({ guard: again, dbFile: db }), 'old');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a hidden window that reads, or wakes to another board, gives a reading with ok false', async () => {
  const { dir, g } = setup();
  try {
    g.register(); // the section exists
    const { READERS } = await import('../src/trial.mjs');
    assert.equal(READERS.sleep({ differences: 0, reads: 1 }).ok, false);
    assert.equal(READERS.sleep({ differences: 1, reads: 0 }).ok, false);
    assert.equal(READERS.sleep({ differences: 0, reads: 0 }).ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A stub board: answers each list read with the next entry of `answers` ([change, body]); the stream stays open until the client leaves.
async function stub(answers) {
  let i = 0;
  const srv = createServer((req, res) => {
    if (req.url.startsWith('/api/stream')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': hi\n\n'); return; }
    const [change, body] = answers[Math.min(i++, answers.length - 1)];
    res.writeHead(200, { 'x-change': String(change) }); res.end(body);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => { srv.closeAllConnections(); srv.close(); } };
}

test('a hide and a wake in the middle of a board change gives no difference', async () => {
  // the first read is answered while a change lands: the list is the old one and the change number is the new one
  const s = await stub([[5, 'old'], [5, 'new'], [5, 'new'], [5, 'new'], [5, 'new']]);
  try { assert.equal((await sleepLook(s.base)).mismatches, 0); } finally { s.close(); }
});

test('a list that stays different after waking, with the same change number, is a difference', async () => {
  const s = await stub([[5, 'one'], [5, 'one'], [5, 'two']]);
  try { assert.equal((await sleepLook(s.base)).mismatches, 1); } finally { s.close(); }
});

test('a start with no record runs the light-window trial and switches it on on a pass', async () => {
  const { dir, file, db, g } = setup();
  try {
    assert.equal(await windowTrialAtStart({ guard: g, name: 'light-window', dbFile: db }), 'new');
    const s = JSON.parse(readFileSync(file, 'utf8'))['light-window'];
    assert.equal(s.on, true); assert.equal(s.record.result, 'passed'); assert.equal(s.readings.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('with the board unchanged a live reading reads one row and writes no reading', async () => {
  const { dir, db, g } = setup();
  try {
    await runLightWindowTrial({ guard: g, dbFile: db });
    const urls = []; let change = '5';
    const server = createServer((req, res) => { urls.push(req.url); res.setHeader('x-change', change); res.setHeader('x-total-count', '0'); res.end('[]'); });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`, count = () => JSON.parse(readFileSync(join(dir, 'trial.json'), 'utf8'))['light-window'].readings.length;
    try {
      await liveReading(g, 'light-window', base, 't'); // first look: the marker is new
      const n = count(); urls.length = 0;
      await liveReading(g, 'light-window', base, 't'); // unchanged: one row, no reading
      assert.equal(count(), n); assert.equal(urls.length, 1); assert.match(urls[0], /limit=1(&|$)/);
      urls.length = 0; change = '6'; await liveReading(g, 'light-window', base, 't');
      assert.equal(count(), n, 'the route writes the reading, not the look');
      assert.deepEqual(urls.map(u => new URL(u, base).searchParams.toString()), ['limit=1', 'closed=short&all=1'], 'a board that moved is read once, whole');
    } finally { server.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a live look at a board that moves at every read is one read of the list, and the route compares it', async () => {
  const { dir, file, db, g } = setup();
  try {
    await runLightWindowTrial({ guard: g, dbFile: db });
    const work = open(db), token = 't';
    work.upsertTicket({ id: 'C-1', source: 'test', title: 'closed', job: 'build', body: 'Some text.', intent: 'closed' });
    const api = createApi(work, { token, log: () => {}, light: { on: () => g.active('light-window'), reading: x => g.reading('light-window', x) } });
    let lists = 0;
    api.prependListener('request', req => { if (/closed=short/.test(req.url)) lists++; work.upsertTicket({ id: 'M-1', source: 'test', title: `moved ${Math.random()}`, job: 'build', intent: 'open' }); });
    await new Promise(r => api.listen(0, '127.0.0.1', r));
    const total = () => JSON.parse(readFileSync(file, 'utf8'))['light-window'].readings.reduce((n, r) => n + (r.n ?? 1), 0);
    try {
      const was = total();
      assert.equal(await liveReading(g, 'light-window', `http://127.0.0.1:${api.address().port}`, token), true);
      assert.equal(lists, 1);
      assert.equal(total(), was + 1, 'one reading, from the route');
      assert.equal(JSON.parse(readFileSync(file, 'utf8'))['light-window'].readings.at(-1).ok, true);
    } finally { api.closeAllConnections(); await new Promise(r => api.close(r)); work.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a light-window trial that throws (not a lock) at the start leaves a failed record with its cause and a false reading, and the next start tries again', async () => {
  const { dir, db, g } = setup();
  try {
    const serve = () => { throw new Error('the copy could not be served'); };
    assert.equal(await windowTrialAtStart({ guard: g, name: 'light-window', dbFile: db, serve }), 'old');
    const e = g.entry('light-window');
    assert.equal(e.record.result, 'failed'); assert.match(e.record.error, /served/); assert.equal(e.readings.at(-1).ok, false);
    assert.equal(await windowTrialAtStart({ guard: g, name: 'light-window', dbFile: db }), 'new'); // the next start passes and switches on
    assert.equal(g.entry('light-window').on, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

import { lightLook } from '../src/trial-window.mjs';
function fakeBoard(handler) {
  return new Promise(ok => { const srv = createServer(handler); srv.listen(0, '127.0.0.1', () => ok({ base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() })); });
}
const row = (id, extra = {}) => ({ id, title: id, stage: 'done', intent: 'closed', blockers: [], ...extra });

test('light look: a board change during the check is no difference, and a real one names the ticket and the field', async () => {
  let n = 0, still = false;
  const full = [row('T-1'), row('T-2')];
  const b = await fakeBoard((req, res) => {
    const u = new URL(req.url, 'http://x');
    const short = u.searchParams.get('closed') === 'short';
    if (u.searchParams.get('limit') === '1') n++;
    res.setHeader('x-change', String(still ? 7 : n));
    const list = short ? full.map((t, i) => (i === 1 ? { ...t, short: true, stage: still ? 'ready' : 'done' } : { ...t, short: true })) : full;
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(list.slice(Number(u.searchParams.get('offset') ?? 0))));
  });
  try {
    // the change number moves on every read: the check keeps no difference
    const moving = await lightLook(b.base, 't', 3);
    assert.equal(moving.mismatches, 0); assert.equal(moving.moved, true);
    // a still board with a real difference: named
    still = true;
    const real = await lightLook(b.base, 't', 3);
    assert.equal(real.mismatches, 1); assert.deepEqual(real.detail, [{ ticket: 'T-2', field: 'stage' }]);
  } finally { b.close(); }
});
