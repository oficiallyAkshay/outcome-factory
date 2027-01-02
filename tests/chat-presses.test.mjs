// The records of a chat press, the count of them and the planted press (src/chat-presses.mjs, src/chat-plant.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { pressStart, pressEnd, readPresses, readAnyPresses, chatOpens, PLANTED_OPEN } from '../src/chat-presses.mjs';
import { plantedPress, turnOf, plantUrl, browserDrive } from '../src/chat-plant.mjs';

const board = () => { const db = open(':memory:'); db.upsertTicket({ id: 'A-1', source: 't' }); return db; };
// One whole press: start at t, end after `ms` with the outcome.
const press = (db, t, ms, o = {}, outcome = 'ready') => { const { id } = pressStart(db, { ticket: o.ticket ?? 'A-1', place: o.place ?? 'needs', held: o.held }, t); if (ms !== null) pressEnd(db, id, { outcome }, t + ms); return id; };
const NOW = 1_000_000_000_000;
const cases = db => { press(db, NOW - 69000, 100, { ticket: PLANTED_OPEN, place: 'needs' }); press(db, NOW - 68000, 100, { ticket: PLANTED_OPEN, place: 'graph' }); press(db, NOW - 67000, 100, { ticket: PLANTED_OPEN, place: 'graph', held: true }); };

test('a press start sent again with its key is the same press', () => {
  const db = board();
  const a = pressStart(db, { ticket: 'A-1', place: 'needs', key: 'k-1' }, NOW), b = pressStart(db, { ticket: 'A-1', place: 'needs', key: 'k-1' }, NOW + 900);
  assert.deepEqual(b, a);
  assert.equal(readPresses(db).length, 1);
});

test('each press stores one start record and one end record', () => {
  const db = board();
  const id = press(db, NOW - 5000, 300);
  const [p] = readPresses(db);
  assert.equal(p.id, id);
  assert.equal(p.ticket, 'A-1'); assert.equal(p.place, 'needs'); assert.equal(p.end.outcome, 'ready'); assert.equal(p.end.at - p.at, 300);
  assert.equal(db.kvKeys('chat-press:').length, 2);
  assert.throws(() => pressEnd(db, id, { outcome: 'ready' }), { status: 409 });
  assert.throws(() => pressStart(db, { ticket: 'A-1', place: 'moon' }), { status: 400 });
  assert.throws(() => pressStart(db, { ticket: 'NOPE', place: 'mac' }), { status: 404 });
});

test('19 good presses print 19, once each missing case has a good press', () => {
  const db = board();
  cases(db);
  for (let i = 0; i < 16; i++) press(db, NOW - 5000 + i * 100, 500, { ticket: PLANTED_OPEN });
  assert.equal(chatOpens(db, NOW).count, 19);
});

test('a press with no field resets to 0', () => {
  const db = board(); cases(db);
  press(db, NOW - 5000, 100, { ticket: PLANTED_OPEN }, 'failed');
  assert.equal(chatOpens(db, NOW).count, 0);
  press(db, NOW - 4000, 100, { ticket: PLANTED_OPEN });
  assert.equal(chatOpens(db, NOW).count, 1);
});

test('the closed note on an open question resets, on a closed question it adds nothing', () => {
  const db = board(); db.upsertTicket({ id: 'B-1', source: 't' }); cases(db);
  assert.equal(chatOpens(db, NOW).count, 3);
  press(db, NOW - 5000, 100, { ticket: PLANTED_OPEN }, 'closed');
  const r = chatOpens(db, NOW);
  assert.equal(r.count, 0);
  assert.ok(r.why.some(l => /closed note showed on an open question/.test(l)));
  const db2 = board(); cases(db2);
  press(db2, NOW - 5000, 100, { ticket: PLANTED_OPEN }, 'ready');
  const id = pressStart(db2, { ticket: 'A-1', place: 'needs' }, NOW - 4000).id; // a ticket with no open question
  pressEnd(db2, id, { outcome: 'closed' }, NOW - 3900);
  assert.equal(chatOpens(db2, NOW).count, 4);
});

test('a start with no end after 10 seconds resets; one under 10 seconds waits', () => {
  const db = board(); cases(db);
  press(db, NOW - 20_000, null, { ticket: PLANTED_OPEN });
  assert.equal(chatOpens(db, NOW).count, 0);
  const db2 = board(); cases(db2);
  press(db2, NOW - 3000, null, { ticket: PLANTED_OPEN });
  assert.equal(chatOpens(db2, NOW).count, 3);
});

test('a press of 3 seconds adds nothing', () => {
  const db = board(); cases(db);
  press(db, NOW - 5000, 3000);
  assert.equal(chatOpens(db, NOW).count, 3);
});

test('each missing case prints 0 and --why names it', () => {
  const names = [/Needs page/, /graph/, /held back 5 seconds/];
  for (let skip = 0; skip < 3; skip++) {
    const db = board();
    const rows = [() => press(db, NOW - 9000, 100, { ticket: PLANTED_OPEN, place: 'needs' }), () => press(db, NOW - 8000, 100, { ticket: PLANTED_OPEN, place: 'graph' }), () => press(db, NOW - 7000, 100, { ticket: PLANTED_OPEN, place: skip === 0 ? 'graph' : 'needs', held: true })];
    rows.forEach((f, i) => i !== skip && f());
    const r = chatOpens(db, NOW);
    assert.equal(r.count, 0, `case ${skip}`);
    const missing = r.why.filter(l => l.startsWith('missing:'));
    assert.equal(missing.length, 1);
    assert.match(missing[0], names[skip]);
  }
});

test('the planted press sends no message and ends every press it starts', async () => {
  const db = board();
  const seen = [];
  await plantedPress(db, async ctx => { seen.push([ctx.place, ctx.held]); ctx.start(); ctx.end('ready'); }, () => NOW);
  await plantedPress(db, async () => { throw new Error('no browser'); }, () => NOW + 10);
  const ps = readPresses(db);
  assert.equal(ps.length, 1); // the second press is on a proof: it is in the record of every kind only
  assert.ok(ps.every(p => p.planted && p.ticket === PLANTED_OPEN && p.end));
  assert.deepEqual(readAnyPresses(db).map(p => [p.kind, p.end.outcome]), [['question', 'ready'], ['proof', 'failed']]);
  assert.equal(db.kvKeys('chat-').filter(k => /message/.test(k)).length, 0);
  assert.deepEqual(db.entries('A-1', 'note'), []);
  const turns = Array.from({ length: 8 }, (_, n) => turnOf(n));
  assert.equal(turns.filter(t => t.held).length, 2);
  assert.ok(turns.filter(t => t.held).some(t => t.place === 'needs') && turns.filter(t => t.held).some(t => t.place === 'graph'));
  assert.equal(turns.filter(t => t.place === 'graph').length, 4);
});

test('the API records a press and answers for a planted question without a model', async () => {
  const db = board();
  const srv = createApi(db, { token: 't0k', agent: { complete() { throw new Error('a model was called'); } } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`, h = { 'content-type': 'application/json', authorization: 'Bearer t0k' };
  try {
    const s = await fetch(`${base}/api/chat-presses`, { method: 'POST', headers: h, body: JSON.stringify({ ticket: 'A-1', place: 'mac' }) });
    assert.equal(s.status, 201);
    const { id } = await s.json();
    assert.equal((await fetch(`${base}/api/chat-presses/${id}/end`, { method: 'POST', headers: h, body: JSON.stringify({ outcome: 'ready' }) })).status, 200);
    assert.equal((await fetch(`${base}/api/chat-presses/${id}/end`, { method: 'POST', headers: h, body: JSON.stringify({ outcome: 'ready' }) })).status, 409);
    assert.equal((await fetch(`${base}/api/chat-presses`, { method: 'POST', headers: h, body: JSON.stringify({ ticket: 'A-1', place: 'x' }) })).status, 400);
    assert.equal((await (await fetch(`${base}/api/questions/${PLANTED_OPEN}/chat`, { headers: h })).json()).open, true);
    assert.equal((await fetch(`${base}/api/questions/${PLANTED_OPEN}/chat`, { method: 'POST', headers: h, body: JSON.stringify({ text: 'hi' }) })).status, 409);
  } finally { srv.close(); }
});

test('an unreadable store exits with an error and prints no number; a readable one prints one number', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chatp-'));
  const cfg = join(dir, 'of.json');
  writeFileSync(cfg, JSON.stringify({ db: 'missing.db' }));
  const run = (...a) => spawnSync(process.execPath, ['bin/of.mjs', 'questions', 'check', 'chat-opens', '--config', cfg, ...a], { encoding: 'utf8' });
  const bad = run();
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /cannot read the store/);
  const db = open(join(dir, 'missing.db')); db.close();
  const good = run();
  assert.equal(good.status, 0);
  assert.equal(good.stdout, '0\n');
  const why = run('--why');
  assert.equal(why.stdout.split('\n').filter(l => l.startsWith('missing:')).length, 4); // three cases and the cause line: no planted press has run yet
});

test('the planted press opens the engine page server when chatPlant.url is not set', () => {
  assert.equal(plantUrl({ port: 7420, chatPlant: {} }), 'http://127.0.0.1:7420');
  assert.equal(plantUrl({ port: 7420 }), 'http://127.0.0.1:7420');
  assert.equal(plantUrl({ port: 7420, chatPlant: { url: 'http://app.example:9' } }), 'http://app.example:9');
});

test('the hourly planted press is on with the default config, and a missing browser is a failed press that says why', async () => {
  const { plantHours } = await import('../src/chat-plant.mjs');
  assert.equal(plantHours({}), 0.25);
  assert.equal(plantHours({ chatPlant: {} }), 0.25);
  assert.equal(plantHours({ chatPlant: false }), 0);
  const db = board(); cases(db);
  const out = await plantedPress(db, browserDrive({ url: 'http://127.0.0.1:1', chrome: '/bin/chrome', load: async () => { throw new Error("Cannot find package 'puppeteer-core'"); } }), () => NOW);
  assert.match(out.error, /puppeteer-core/);
  const line = chatOpens(db, NOW + 60_000).why.find(l => /planted/.test(l) && /failed/.test(l));
  assert.match(line, /the press failed: puppeteer-core is not installed beside the engine \(Cannot find package 'puppeteer-core'\)/);
});

test('a missing Chrome or puppeteer-core is named in the failed press', async () => {
  const db = board(); cases(db);
  const a = await plantedPress(db, browserDrive({ url: 'http://x', chrome: null, load: async () => ({}) }), () => NOW);
  assert.match(a.error, /no Chrome found/);
  const b = await plantedPress(db, browserDrive({ url: 'http://x', chrome: '/bin/chrome', load: async () => { throw new Error('nope'); } }), () => NOW);
  assert.match(b.error, /puppeteer-core is not installed/);
});

test('--why names a missing browser as its own line', async () => {
  const db = board();
  await plantedPress(db, browserDrive({ url: 'http://x', chrome: '/bin/chrome', load: async () => { throw new Error('nope'); } }), () => NOW);
  const why = chatOpens(db, NOW + 60_000).why;
  assert.equal(why.filter(l => /^missing: the press browser/.test(l)).length, 1);
  assert.match(why.find(l => /^missing: the press browser/.test(l)), /puppeteer-core is not installed/);
  const db2 = board();
  await plantedPress(db2, async () => { throw new Error('page timed out'); }, () => NOW);
  assert.equal(chatOpens(db2, NOW + 60_000).why.some(l => /^missing: the press browser/.test(l)), false);
});

test('--why names the cause when no planted press exists and when the app does not answer', async () => {
  const empty = chatOpens(board(), NOW).why;
  assert.ok(empty.some(l => /^missing: no planted press has run yet/.test(l)));
  const db = board();
  await plantedPress(db, async () => { throw new Error('net::ERR_CONNECTION_REFUSED at http://127.0.0.1:7420'); }, () => NOW);
  const why = chatOpens(db, NOW + 60_000).why;
  assert.match(why.find(l => /did not answer/.test(l)), /^missing: the app did not answer the press: net::ERR_CONNECTION_REFUSED/);
  assert.equal(why.some(l => /no planted press has run yet/.test(l)), false);
});

test('the engine queues the chatPlant job with no chatPlant.url: its hours do not read the setting', async () => {
  const { readFileSync } = await import('node:fs');
  const line = readFileSync(new URL('../bin/of.mjs', import.meta.url), 'utf8').split('\n').find(l => /^\s*chatPlant: \{ hours:/.test(l));
  assert.ok(line, 'the periodic table holds a chatPlant job');
  assert.match(line, /hours: \(\) => plantHours\(b\.cfg\),/);
  assert.doesNotMatch(line.split('run:')[0], /chatPlant\??\.url/);
  assert.match(line, /url: plantUrl\(b\.cfg\)/);
});

test('with an empty config the planted press leaves one start record and one end record', async () => {
  const db = board(); cases(db);
  const url = plantUrl({ port: 7420 });
  let opened = null;
  const out = await plantedPress(db, async d => { opened = url; d.start(); d.end('ready'); }, () => NOW);
  assert.equal(opened, 'http://127.0.0.1:7420');
  assert.ok(out.id);
  const { readAnyPresses } = await import('../src/chat-presses.mjs');
  const rows = readAnyPresses(db).filter(r => r.id === out.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].end?.outcome, 'ready');
});

test('the number reads above 0 after planted presses alone, and a held press ready in 6 seconds is good', () => {
  const db = board();
  press(db, NOW - 69000, 100, { ticket: PLANTED_OPEN, place: 'needs' }); press(db, NOW - 68000, 100, { ticket: PLANTED_OPEN, place: 'graph' });
  press(db, NOW - 67000, 100, { ticket: PLANTED_OPEN, place: 'graph', held: true });
  assert.equal(chatOpens(db, NOW).count, 3);
  const db2 = board();
  press(db2, NOW - 69000, 100, { ticket: PLANTED_OPEN, place: 'needs' }); press(db2, NOW - 68000, 100, { ticket: PLANTED_OPEN, place: 'graph' });
  press(db2, NOW - 67000, 6000, { ticket: PLANTED_OPEN, place: 'graph', held: true });
  const r = chatOpens(db2, NOW);
  assert.equal(r.count, 3); assert.deepEqual(r.why.filter(l => l.startsWith('missing:')), []);
});

test('--why names the rule that last set the count to 0 and the press behind it', () => {
  const rules = [['a press with no working field', db => press(db, NOW - 5000, 100, { ticket: PLANTED_OPEN }, 'failed')],
    ['the closed note on an open question', db => press(db, NOW - 5000, 100, { ticket: PLANTED_OPEN }, 'closed')],
    ['a start with no end record after 10 seconds', db => press(db, NOW - 20_000, null, { ticket: PLANTED_OPEN })]];
  for (const [rule, f] of rules) {
    const db = board(); cases(db); f(db);
    const r = chatOpens(db, NOW);
    assert.equal(r.count, 0);
    assert.equal(r.last.rule, rule);
    const [line] = r.why.filter(l => l.startsWith('last reset:'));
    assert.ok(line.startsWith(`last reset: ${rule}: press `), line);
    assert.ok(line.includes(PLANTED_OPEN) && line.includes('(planted)') && line.includes(readPresses(db).at(-1).id), line);
  }
  const db = board(); cases(db);
  assert.equal(chatOpens(db, NOW).last, null);
  assert.ok(!chatOpens(db, NOW).why.some(l => l.startsWith('last reset:')));
});

test('--why names a slow press that keeps the count from rising', () => {
  const db = board();
  press(db, NOW - 9000, 3000, { ticket: PLANTED_OPEN, place: 'needs' });
  const r = chatOpens(db, NOW);
  assert.equal(r.count, 0);
  assert.ok(r.why.some(l => /was slow, so the count cannot rise: .*ended in 3000 ms, over the limit of 2000 ms/.test(l)), r.why.join('\n'));
});

test('fresh planted presses with a working field in 2 seconds and no chat failure give a count above 0', async () => {
  const db = board(); let t = NOW - 30 * 900_000;
  const drive = async c => { t += 100; c.start('v1'); t += 1900; c.end('ready'); };
  for (let i = 0; i < 24; i++) { await plantedPress(db, drive, () => t); t += 900_000 - 2000; }
  const r = chatOpens(db, t);
  assert.ok(r.count > 0, r.why.join('\n'));
  assert.equal(r.last, null);
});

// A machine that holds an empty or old store printed 0 for the live presses. The live engine gives the count, and --why names the store it read.
test('GET /api/chat-opens gives the count and the reasons of the live presses, and the command prints them when the engine address is set', async () => {
  const db = board(); let t = Date.now() - 24 * 900_000;
  const drive = async c => { t += 100; c.start('v1'); t += 1900; c.end('ready'); };
  for (let i = 0; i < 20; i++) { await plantedPress(db, drive, () => t); t += 900_000 - 2000; }
  const live = chatOpens(db);
  assert.ok(live.count > 0, live.why.join('\n'));
  const srv = createApi(db, { token: 't0k', agent: {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const address = `http://127.0.0.1:${srv.address().port}`;
  try {
    const got = await (await fetch(`${address}/api/chat-opens`, { headers: { authorization: 'Bearer t0k' } })).json();
    assert.equal(got.count, live.count);
    assert.deepEqual(got.why, live.why);
    // The command runs in a child process: the server must answer while this one waits, so it is run asynchronously.
    const dir = mkdtempSync(join(tmpdir(), 'chatp-'));
    const cfg = join(dir, 'of.json');
    writeFileSync(cfg, JSON.stringify({ db: 'empty.db' }));
    open(join(dir, 'empty.db')).close();
    const run = (env, ...a) => new Promise(ok => { const c = spawn(process.execPath, ['bin/of.mjs', 'questions', 'check', 'chat-opens', '--config', cfg, ...a], { env: { ...process.env, ...env }, encoding: 'utf8' }); let out = ''; c.stdout.on('data', d => { out += d; }); c.on('close', code => ok({ code, out })); });
    // The store on this machine holds no press: it prints 0 and says which store it read and that it holds none.
    const own = await run({ OF_ENGINE_ADDRESS: '', OF_ENGINE_TOKEN: '' }, '--why');
    assert.equal(own.out.split('\n')[0], '0');
    assert.match(own.out, /store: .*empty\.db, 0 chat presses in it/);
    // With the engine's address and token the live count is printed.
    const viaEngine = await run({ OF_ENGINE_ADDRESS: address, OF_ENGINE_TOKEN: 't0k' });
    assert.equal(viaEngine.out, `${live.count}\n`);
    const why = await run({ OF_ENGINE_ADDRESS: address, OF_ENGINE_TOKEN: 't0k' }, '--why');
    assert.match(why.out, /^\d+\nstore: the live engine\n/);
  } finally { srv.close(); }
});

test('a browser or an app that failed once is no cause after a later planted press got past it (the live lines that held the count at 0)', () => {
  const db = board(); cases(db);
  const fail = (t, reason, place = 'graph') => { const { id } = pressStart(db, { ticket: PLANTED_OPEN, place }, t); pressEnd(db, id, { outcome: 'failed', reason }, t + 50); };
  fail(NOW - 9000, 'puppeteer-core is not installed beside the engine (Cannot find package)');
  fail(NOW - 8000, 'Navigation timeout of 30000 ms exceeded');
  assert.ok(chatOpens(db, NOW).why.some(l => /^missing: the press browser/.test(l)) === false, 'the newest failure is the timeout, so the browser is named no more');
  assert.ok(chatOpens(db, NOW).why.some(l => /^missing: the app did not answer/.test(l)));
  fail(NOW - 7000, 'No element found for selector: [data-question="planted-chat-open"]');
  const r = chatOpens(db, NOW);
  assert.equal(r.count, 0);
  assert.equal(r.why.some(l => /^missing: the (press browser|app did not answer)/.test(l)), false, r.why.join('\n'));
  assert.ok(r.why.some(l => l.startsWith('last reset: a press with no working field:') && l.includes('No element found')));
});

test('--why names the rule behind the newest press that did not count, whatever the cause', () => {
  const cases3 = [['a working field slower than its limit', db => press(db, NOW - 5000, 3000, { ticket: PLANTED_OPEN })],
    ['a press with no working field', db => press(db, NOW - 5000, 100, { ticket: PLANTED_OPEN }, 'failed')],
    ['a start with no end record yet', db => press(db, NOW - 3000, null, { ticket: PLANTED_OPEN })]];
  for (const [rule, f] of cases3) {
    const db = board(); cases(db); f(db);
    const r = chatOpens(db, NOW);
    assert.equal(r.newest.rule, rule);
    assert.ok(r.why[0].startsWith(`newest press that did not count: ${rule}: press ${readPresses(db).at(-1).id}`), r.why[0]);
  }
  const db = board(); cases(db);
  assert.equal(chatOpens(db, NOW).newest, null);
  assert.ok(!chatOpens(db, NOW).why.some(l => l.startsWith('newest press that did not count')));
});

// The press is timed to the field showing: typing the text and reading Send on a busy machine is no part of the field opening.
test('a planted press on a pinned page whose field shows in 300 ms is counted though typing took 5 seconds', async () => {
  const db = board(); let t = NOW - 30 * 900_000;
  const pinned = async () => ({ page: { source: 'pinned', commit: 'abc', branch: 'main' }, dir: null, behind: false });
  const asked = [];
  const page = {
    setRequestInterception() {}, on() {}, screenshot() {}, goto: async () => {}, evaluate: async () => {}, click: async () => {},
    waitForSelector: async (sel, o) => { asked.push([sel, o?.visible || o?.hidden]); if (sel === '[data-chat-closed]' && !o?.hidden) await new Promise(() => {}); if (sel === '[data-chat-field]') t += 300; },
    $eval: async () => 'v1', type: async () => { t += 5000; },
  };
  const load = async () => ({ default: { launch: async () => ({ newPage: async () => page, close: async () => {} }) } });
  const drive = browserDrive({ url: 'http://x:1', chrome: '/bin/chrome', load });
  for (let i = 0; i < 24; i++) { await plantedPress(db, ctx => drive(ctx), () => t, pinned); t += 900_000; }
  assert.ok(asked.filter(([sel]) => sel.startsWith('[data-chat-')).every(([, v]) => v === true), 'the field and the note are waited for until shown');
  const r = chatOpens(db, t);
  assert.ok(r.count > 0, r.why.join('\n'));
  assert.equal(r.last, null); assert.equal(r.newest, null);
});

// The engine writes no token into the served page, so a browser the press opens is not signed in: every read is a 401 and the app draws no
// planted question. The press sends the engine's file token with each call of its page.
test('a planted press on the pinned page is counted because the press page is signed in with the file token', async () => {
  const db = board(); let t = NOW - 30 * 900_000, headers = null;
  const pinned = async () => ({ page: { source: 'pinned', commit: null, branch: null }, dir: null, behind: false });
  const page = {
    setRequestInterception() {}, on() {}, screenshot() {}, goto: async () => {}, evaluate: async () => {}, click: async () => {},
    setExtraHTTPHeaders: async h => { headers = h; },
    waitForSelector: async (sel, o) => { if (sel.startsWith('[data-question=') && !headers?.authorization) throw new Error('no element'); if (sel === '[data-chat-field]') t += 300; if (sel === '[data-chat-closed]' && !o?.hidden) await new Promise(() => {}); },
    $eval: async () => 'v1', type: async () => {},
  };
  const load = async () => ({ default: { launch: async () => ({ newPage: async () => page, close: async () => {} }) } });
  const drive = browserDrive({ url: 'http://x:1', chrome: '/bin/chrome', load, token: 'file-token' });
  for (let i = 0; i < 24; i++) { await plantedPress(db, ctx => drive(ctx), () => t, pinned); t += 900_000; }
  assert.deepEqual(headers, { authorization: 'Bearer file-token' });
  const r = chatOpens(db, t);
  assert.ok(r.count > 0, r.why.join('\n'));
  assert.equal(r.last, null); assert.equal(r.newest, null);
  // Without the token the same page draws nothing and the press is a reset that --why names.
  const db2 = board(); headers = null;
  await plantedPress(db2, ctx => browserDrive({ url: 'http://x:1', chrome: '/bin/chrome', load, token: null, ...{} })({ ...ctx }), () => t, pinned).catch(() => {});
  assert.equal(chatOpens(db2, t).count, 0);
});

// A real press from the app (an owner's press) that failed or never ended is no planted press: it resets nothing and adds nothing.
test('a real press that failed, or never ended, does not reset the count of planted presses and is listed apart', () => {
  const db = board(); cases(db);
  press(db, NOW - 30_000, 100, {}, 'failed'); press(db, NOW - 20_000, null, { place: 'mac' });
  const r = chatOpens(db, NOW);
  assert.equal(r.count, 3); assert.equal(r.last, null); assert.equal(r.newest, null);
  assert.equal(r.why.filter(l => /a real press that adds nothing to the count/.test(l)).length, 2, r.why.join('\n'));
});

test('a planted press on a pinned page with a working field in 2 seconds is counted and resets nothing', () => {
  const db = board();
  const page = { source: 'pinned', commit: 'abc123', branch: 'main', behind: false };
  const one = (t, o) => { const { id } = pressStart(db, { ticket: PLANTED_OPEN, page, ...o }, t); pressEnd(db, id, { outcome: 'ready' }, t + 2000); };
  one(NOW - 60_000, { place: 'needs' }); one(NOW - 50_000, { place: 'graph' }); one(NOW - 40_000, { place: 'graph', held: true });
  press(db, NOW - 30_000, null, {}, 'ready'); // a real press that never ended, just before
  const r = chatOpens(db, NOW);
  assert.equal(r.count, 3); assert.equal(r.last, null); assert.equal(r.newest, null);
});

test('--why prints the reset rule by name for the newest planted press that was not counted', () => {
  const db = board(); cases(db);
  press(db, NOW - 5000, 100, { ticket: PLANTED_OPEN }, 'failed');
  press(db, NOW - 4000, 100, {}, 'ready'); // a real press after it
  const r = chatOpens(db, NOW);
  assert.ok(r.why[0].startsWith('newest press that did not count: a press with no working field: press '), r.why[0]);
  assert.ok(r.why.some(l => l.startsWith('last reset: a press with no working field: press ')));
});

// A press that comes from the closed planted object to the open one with no reload: the closed note is still in the page when the open object is drawn.
test('a planted press from the closed object to the open one is not ended as the closed note on an open question', async () => {
  const db = board(); let t = NOW - 30 * 900_000, stale = false;
  const pinned = async () => ({ page: { source: 'pinned', commit: 'abc', branch: 'main' }, dir: null, behind: false });
  const page = {
    setRequestInterception() {}, on() {}, screenshot() {}, goto: async () => {}, evaluate: async () => {}, $: async () => null,
    click: async sel => { if (/closed/.test(sel)) stale = true; },
    waitForSelector: async (sel, o) => {
      if (sel === '[data-chat-closed]' && o?.hidden) { stale = false; return; }
      if (sel === '[data-chat-closed]') { if (!stale) await new Promise(() => {}); return; }
      if (sel === '[data-chat-field]') { await new Promise(r => setTimeout(r, 5)); t += 300; }
    },
    $eval: async () => 'v1', type: async () => {},
  };
  const load = async () => ({ default: { launch: async () => ({ newPage: async () => page, close: async () => {} }) } });
  const drive = browserDrive({ url: 'http://x:1', chrome: '/bin/chrome', load });
  for (let i = 0; i < 24; i++) { stale = false; await plantedPress(db, ctx => drive(ctx), () => t, pinned); t += 900_000; }
  const r = chatOpens(db, t);
  assert.equal(r.last, null, r.why.join('\n')); assert.ok(r.count > 0, r.why.join('\n'));
});

// The closed note of the other object is still showing when the press reads the page; the field follows 300 ms later.
test('a planted press whose stale closed note shows before the field is counted and does not reset the count', async () => {
  const db = board(); let t = NOW - 30 * 900_000;
  const pinned = async () => ({ page: { source: 'pinned', commit: 'abc', branch: 'main' }, dir: null, behind: false });
  let fieldCalls = 0;
  const page = {
    setRequestInterception() {}, on() {}, screenshot() {}, goto: async () => {}, evaluate: async () => {}, click: async () => {}, $: async () => null,
    waitForSelector: async (sel, o) => {
      if (sel === '[data-chat-closed]') { if (o?.hidden) return; return; }
      if (sel === '[data-chat-field]') { fieldCalls++; if (fieldCalls % 2) await new Promise(() => {}); t += 300; }
    },
    $eval: async () => 'v1', type: async () => {},
  };
  const load = async () => ({ default: { launch: async () => ({ newPage: async () => page, close: async () => {} }) } });
  const drive = browserDrive({ url: 'http://x:1', chrome: '/bin/chrome', load });
  for (let i = 0; i < 24; i++) { await plantedPress(db, ctx => drive(ctx), () => t, pinned); t += 900_000; }
  const r = chatOpens(db, t);
  assert.equal(r.last, null, r.why.join('\n')); assert.ok(r.count > 0, r.why.join('\n'));
});
