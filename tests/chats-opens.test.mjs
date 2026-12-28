// `chats check opens`: twice the smaller of the two runs (proofs, questions) of newest good presses (src/chats-opens.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { pressStart, pressEnd } from '../src/chat-presses.mjs';
import { PLANTED_OPEN, PLANTED_CLOSED, PLANTED_PROOF_OPEN, PLANTED_PROOF_CLOSED } from '../src/chat-planted.mjs';
import { chatsOpens, fileMisses, judgeOpen } from '../src/chats-opens.mjs';
import { plantedPress, browserDrive, plantHours } from '../src/chat-plant.mjs';
import { prepareChat } from '../src/chat-service.mjs';

const NOW = 1_000_000_000_000;
const OPEN = { question: PLANTED_OPEN, proof: PLANTED_PROOF_OPEN }, CLOSED = { question: PLANTED_CLOSED, proof: PLANTED_PROOF_CLOSED };
let clock = NOW - 1_000_000;
// One press of a kind: start, then an end `ms` later (null: no end). o: { object, outcome, planted, version, test, field }.
const press = (db, kind, ms, o = {}) => {
  const at = (clock += 1000);
  const { id } = pressStart(db, { kind, id: o.object ?? OPEN[kind], place: kind === 'proof' ? 'outcome' : 'needs', version: o.version, test: o.test, session: o.session }, at);
  if (ms !== null) pressEnd(db, id, { outcome: o.outcome ?? 'ready', reason: o.reason, field: o.field }, at + ms);
  return id;
};
const both = (db, n, o) => { for (let i = 0; i < n; i++) { press(db, 'proof', 100, o); press(db, 'question', 100, o); } };
const count = (db, now = NOW) => chatsOpens(db, now).count;

test('a good press of each kind adds one to its run, and the number is twice the smaller run', () => {
  const db = open(':memory:');
  for (let i = 0; i < 3; i++) press(db, 'proof', 500);
  for (let i = 0; i < 5; i++) press(db, 'question', 500);
  assert.deepEqual(chatsOpens(db, NOW).runs, { proof: 3, question: 5 });
  assert.equal(count(db), 6);
});

test('with presses on questions only the number is 0', () => {
  const db = open(':memory:');
  for (let i = 0; i < 12; i++) press(db, 'question', 100);
  assert.equal(count(db), 0);
  assert.ok(chatsOpens(db, NOW).why.some(l => /no planted press on a proof/.test(l)));
});

for (const kind of ['proof', 'question']) {
  test(`${kind}: a slow press adds nothing and resets nothing`, () => {
    const db = open(':memory:'); both(db, 2);
    press(db, kind, 3000);
    assert.equal(count(db), 4);
  });
  test(`${kind}: a failed press resets its run to 0, names its cause and sets only its own kind back`, () => {
    const db = open(':memory:'); both(db, 3);
    press(db, kind, 100, { outcome: 'failed', reason: 'no field' });
    const r = chatsOpens(db, NOW);
    assert.equal(r.runs[kind], 0);
    assert.equal(r.count, 0);
    assert.ok(r.why.some(l => l.includes(`${kind} ${OPEN[kind]}`) && /the press failed: no field/.test(l)));
    press(db, kind, 100);
    assert.equal(count(db), 2);
  });
  test(`${kind}: a start with no end resets after 10 seconds and waits before it`, () => {
    const db = open(':memory:'); both(db, 2);
    press(db, kind, null);
    assert.equal(count(db, clock + 20_000), 0);
    assert.equal(count(db, clock + 3000), 4);
  });
  test(`${kind}: the closed note on an open object resets; on a closed object it adds nothing and resets nothing`, () => {
    const db = open(':memory:'); both(db, 2);
    press(db, kind, 100, { object: CLOSED[kind], outcome: 'closed' });
    assert.equal(count(db), 4);
    press(db, kind, 100, { outcome: 'closed' });
    const r = chatsOpens(db, NOW);
    assert.equal(r.count, 0);
    assert.ok(r.why.some(l => /closed note showed on an open object/.test(l)));
  });
  test(`${kind}: a press left early leaves the run as it was`, () => {
    const db = open(':memory:'); both(db, 2);
    press(db, kind, 4000, { outcome: 'left' });
    assert.equal(count(db), 4);
    press(db, kind, 100, { outcome: 'left' });
    assert.equal(count(db, clock + 20_000), 4);
  });
  test(`${kind}: a test press of every kind of ending leaves both runs as they were and is never a miss`, () => {
    const db = open(':memory:'); both(db, 2);
    press(db, kind, 100, { test: true });
    press(db, kind, 5000, { test: true });
    press(db, kind, 100, { test: true, outcome: 'failed', reason: 'x' });
    press(db, kind, null, { test: true });
    press(db, kind, 100, { session: 'run', outcome: 'failed' });
    press(db, kind, 100, { session: 'review', outcome: 'closed' });
    const r = chatsOpens(db, clock + 60_000);
    assert.equal(r.count, 4);
    assert.deepEqual(r.misses, []);
  });
}

test('a real press needs a field that is enabled and has the focus; no typed text is needed', () => {
  const p = field => ({ id: 'x', kind: 'question', objectId: 'A-1', place: 'mac', open: true, planted: false, at: 0, end: { outcome: 'ready', at: 100, ...(field ? { field } : {}) } });
  assert.deepEqual(judgeOpen(p({ enabled: true, focused: true }), NOW), ['good', '']);
  assert.deepEqual(judgeOpen(p({ enabled: true, focused: false }), NOW), ['bad', 'the field was not enabled with the focus']);
  assert.deepEqual(judgeOpen(p({ enabled: false, focused: true }), NOW), ['bad', 'the field was not enabled with the focus']);
  assert.equal(judgeOpen({ ...p({ enabled: false, focused: false }), planted: true }, NOW)[0], 'good', 'a planted press is judged by its typing, not by this');
});

test('a change of the panel version sets both runs back to 0', () => {
  const db = open(':memory:');
  both(db, 3, { version: '1' });
  assert.equal(count(db), 6);
  press(db, 'question', 100, { version: '2' });
  assert.equal(count(db), 0);
  press(db, 'proof', 100, { version: '2' });
  assert.equal(count(db), 2);
});

test('the number prints, with --why, from a store and exits 1 on one it cannot read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chatso-'));
  const cfg = join(dir, 'of.json');
  writeFileSync(cfg, JSON.stringify({ db: 'missing.db' }));
  const run = (...a) => spawnSync(process.execPath, ['bin/of.mjs', 'chats', 'check', 'opens', '--config', cfg, ...a], { encoding: 'utf8' });
  const bad = run();
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /cannot read the store/);
  const db = open(join(dir, 'missing.db')); both(db, 2); db.close();
  const good = run();
  assert.equal(good.status, 0);
  assert.equal(good.stdout, '4\n');
  assert.equal(run('--why').stdout.split('\n')[0], '4');
});

test('a miss goes once to the ticket door; the same miss joins the open ticket', async () => {
  const db = open(':memory:');
  const filed = [];
  const deps = { file: async plan => { filed.push(plan); return `T-${filed.length}`; }, released: () => false, outcome: 'O-1', repo: 'r' };
  const m = { press: 'p1', kind: 'proof', object: PLANTED_PROOF_OPEN, place: 'outcome', planted: true, reason: 'the press failed: no field', picture: '/tmp/page.png' };
  assert.deepEqual(await fileMisses(db, deps, [m]), ['T-1']);
  assert.deepEqual(await fileMisses(db, deps, [{ ...m, press: 'p2' }]), []);
  assert.equal(filed.length, 1);
  assert.match(filed[0].tickets[0].body, /Write the failing test first/);
  assert.match(filed[0].tickets[0].body, /Press: p1/);
  assert.deepEqual(await fileMisses(db, { ...deps, released: () => true }, [{ ...m, press: 'p3' }]), ['T-2']);
});

test('the planted press runs every 15 minutes, by turns on a proof and a question, and each kind has its held and its closed-to-open turn', async () => {
  assert.equal(plantHours({}), 0.25);
  const db = open(':memory:');
  const seen = [];
  for (let i = 0; i < 8; i++) seen.push(await plantedPress(db, async ctx => { ctx.start(); ctx.end('ready'); }, () => NOW + i));
  assert.deepEqual(seen.map(x => x.kind), ['question', 'proof', 'question', 'proof', 'question', 'proof', 'question', 'proof']);
  for (const kind of ['question', 'proof']) {
    const k = seen.filter(x => x.kind === kind);
    assert.equal(k.filter(x => x.held).length, 1);
    assert.equal(k.filter(x => x.fromClosed).length, 1);
    assert.ok(!k.some(x => x.held && x.fromClosed));
  }
  assert.equal(count(db, NOW + 100_000), 8);
});

test('a planted proof reads as open and closed, and takes no message and calls no model', () => {
  const db = open(':memory:');
  const agent = { complete() { throw new Error('a model was called'); } };
  assert.equal(prepareChat(db, agent, { kind: 'proof', id: PLANTED_PROOF_CLOSED, text: 'hi' }).status, 409);
  const p = prepareChat(db, agent, { kind: 'proof', id: PLANTED_PROOF_OPEN, text: 'hi' });
  assert.equal(p.status, 409);
  assert.match(p.error, /planted proof takes no message/);
  assert.equal(prepareChat(db, agent, { kind: 'question', id: PLANTED_OPEN, text: 'hi' }).status, 409);
});

test('a planted press that fails keeps a picture of the page', async () => {
  const db = open(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'chatpic-'));
  const page = { goto: async () => {}, click: async () => {}, $eval: async () => undefined, waitForSelector: () => new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 5)), screenshot: async ({ path }) => writeFileSync(path, 'png'), setRequestInterception: async () => {}, on() {} };
  const load = async () => ({ default: { launch: async () => ({ newPage: async () => page, close: async () => {} }) } });
  const out = await plantedPress(db, browserDrive({ url: 'http://x', chrome: '/bin/chrome', load, pictures: dir }), () => NOW);
  assert.equal(out.kind, 'question');
  const r = chatsOpens(db, NOW + 60_000);
  assert.equal(r.misses.length, 1);
  assert.ok(r.misses[0].picture && existsSync(r.misses[0].picture));
});
