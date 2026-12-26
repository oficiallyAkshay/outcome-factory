// Every timed outbound call is logged when refused (src/outbound.mjs), and `alarms check retries` reads the log (src/outbound-check.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { open } from '../src/db.mjs';
import { http, run, attach, answered, allowed, statusIn, within } from '../adapters/outbound.mjs';
import { guarded, forget, retryRefused, pruneRefused, SKIPPED } from '../src/refused-call.mjs';
import { plantedRefusal, retriesCount, settleRefused } from '../src/outbound-check.mjs';

const answer = (status, headers = {}) => async () => ({ status, ok: status < 400, headers: { get: k => headers[k] ?? null } });
const status = (code, text = 'x') => Object.assign(new Error(text), { status: code });
const quiet = { log: () => {} };
const rows = db => db.outboundLogs();
const SECRET = 'sign-in-value-never-logged';
const meta = (db, over = {}) => ({ db, call: 'poll', target: 'o/a', signIn: 'login', named: true, ...over });

test('a refused answer writes one row with no sign-in value, and the next good answer writes one more', async () => {
  const db = open(':memory:');
  await http(meta(db, { fetch: answer(403) }), 'https://x.test/a', { headers: { authorization: `Bearer ${SECRET}` } });
  assert.deepEqual(rows(db).map(r => [r.call, r.target, r.signIn, r.event, r.answer]), [['poll', 'o/a', 'login', 'refused', '403']]);
  await http(meta(db, { fetch: answer(403) }), 'https://x.test/a');
  assert.equal(rows(db).length, 2, 'a second refused answer is a second row');
  await http(meta(db, { fetch: answer(200) }), 'https://x.test/a');
  assert.equal(rows(db).at(-1).event, 'good');
  await http(meta(db, { fetch: answer(200) }), 'https://x.test/a');
  assert.equal(rows(db).length, 3, 'a good answer with no refusal before it writes nothing');
  assert.ok(!JSON.stringify(rows(db)).includes(SECRET));
});

test('a 404 read as an answer, a 401, a limit, a 5xx and a lost network are no refusal and write no row', async () => {
  const db = open(':memory:');
  await http(meta(db, { named: false, fetch: answer(404) }), 'https://x.test');
  for (const s of [401, 429, 500, 503]) await http(meta(db, { fetch: answer(s) }), 'https://x.test');
  await http(meta(db, { fetch: answer(403, { 'x-ratelimit-remaining': '0' }) }), 'https://x.test');
  await http(meta(db, { fetch: answer(403, { 'retry-after': '30' }) }), 'https://x.test');
  await assert.rejects(http(meta(db, { fetch: async () => { throw new Error('ECONNRESET'); } }), 'https://x.test'), /ECONNRESET/);
  assert.deepEqual(rows(db), []);
  await http(meta(db, { named: true, fetch: answer(404) }), 'https://x.test');
  assert.equal(rows(db).length, 1, 'a 404 for a thing the settings name is a refusal');
});

test('a command that fails with an HTTP status is read the same way', async () => {
  const db = open(':memory:');
  const failing = async () => { throw Object.assign(new Error('gh exited 1'), { err: 'gh: Resource not accessible (HTTP 403)', out: '' }); };
  await assert.rejects(run({ db, call: 'gh', target: 'o/a', runner: failing }, 'gh', ['api', 'x']), /exited 1/);
  assert.deepEqual(rows(db).map(r => [r.event, r.answer, r.signIn]), [['refused', '403', 'login']]);
  await run({ db, call: 'gh', target: 'o/a', runner: async () => 'ok' }, 'gh', ['api', 'x'], { env: { GH_TOKEN: SECRET } });
  assert.deepEqual(rows(db).map(r => [r.event, r.signIn]), [['refused', 'login'], ['good', 'lent']]);
  assert.ok(!JSON.stringify(rows(db)).includes(SECRET));
  assert.equal(statusIn('The requested URL returned error: 403'), 403);
  assert.equal(statusIn('plain failure'), undefined);
});

test('a log that cannot be written never stops the call and leaves one line', async () => {
  const lines = [], broken = { outboundLog() { throw new Error('disk full'); }, outboundLogs: () => [] };
  const res = await http({ db: broken, call: 'poll', target: 'o/a', fetch: answer(403) }, 'https://x.test');
  assert.equal(res.status, 403);
  const { record } = await import('../adapters/outbound.mjs');
  assert.equal(record({ db: broken, call: 'poll', target: 'o/a' }, { event: 'refused', answer: '403' }, m => lines.push(m)), false);
  assert.match(lines[0], /outbound log not written \(poll\): disk full/);
});

test('inside the guard the rows carry the guard\'s name and target, and the guard logs each time it allows a call again', async () => {
  const db = open(':memory:');
  attach(db);
  try {
    const call = () => run({ call: 'gh', target: 'sub', runner: async () => { throw Object.assign(new Error('x'), { err: 'HTTP 403' }); } }, 'gh', []);
    const g = (o = {}) => guarded(db, { name: 'strays', target: 'o/a', settings: { a: 1 }, ...quiet, ...o }, call);
    assert.equal(await g(), SKIPPED);
    assert.equal(await g(), SKIPPED);
    assert.deepEqual(rows(db).map(r => [r.call, r.target, r.event]), [['strays', 'o/a', 'refused']], 'the second pass makes no call');
    assert.equal(await g({ settings: { a: 2 } }), SKIPPED);
    assert.equal(await g({ settings: { a: 2 }, start: 'next' }), SKIPPED);
    assert.equal(await g({ settings: { a: 2 }, start: 'next', signIn: 'lent' }), SKIPPED);
    assert.equal(forget(db, 'strays', 'o/a'), true);
    assert.equal(await g(), SKIPPED);
    assert.equal(retryRefused(db, 'engine:refused:strays:o/a'), true);
    assert.deepEqual(rows(db).filter(r => r.event === 'allowed').map(r => r.why), ['settings changed', 'engine start', 'sign-in changed', 'forgotten', 'try again']);
    assert.ok(rows(db).every(r => r.call === 'strays'));
  } finally { attach(null); }
});

test('the count: a second refused answer, a refusal with no alarm and a missing planted refusal each print more than 0', async () => {
  const db = open(':memory:');
  const hour = () => db.outboundLog({ call: 'planted-refusal', target: 'self-check', event: 'planted', answer: 'stopped' });
  assert.equal(retriesCount(db), 1, 'no planted refusal in the last hour');
  hour();
  assert.equal(retriesCount(db), 0);
  assert.equal(retriesCount(db, { paused: true }), 1, 'a paused engine prints at least 1');
  // a refusal whose alarm stands
  db.outboundLog({ call: 'strays', target: 'o/a', event: 'refused', answer: '403' });
  assert.equal(retriesCount(db), 1, 'still refused and no alarm names the call and the answer');
  db.alarm({ key: 'engine:refused:strays:o/a', text: 'strays of o/a was refused: GitHub answered 403 for o/a.' });
  assert.equal(retriesCount(db), 0);
  // one more refused answer for the same sign-in is past the first
  db.outboundLog({ call: 'strays', target: 'o/a', event: 'refused', answer: '403' });
  assert.equal(retriesCount(db), 1);
  // an allowed retry starts the count again; each sign-in may try once
  db.outboundLog({ call: 'strays', target: 'o/a', event: 'allowed', why: 'settings changed' });
  assert.equal(retriesCount(db), 0);
  db.outboundLog({ call: 'strays', target: 'o/a', event: 'refused', answer: '403', signIn: 'lent' });
  db.outboundLog({ call: 'strays', target: 'o/a', event: 'refused', answer: '403', signIn: 'login' });
  assert.equal(retriesCount(db), 0, 'one try for each sign-in');
  // a 401 is never counted
  db.outboundLog({ call: 'other', target: 't', event: 'refused', answer: '401' });
  db.outboundLog({ call: 'other', target: 't', event: 'refused', answer: '401' });
  assert.equal(retriesCount(db), 0);
  // a good answer ends the refusal
  db.clearAlarm('engine:refused:strays:o/a');
  db.outboundLog({ call: 'strays', target: 'o/a', event: 'good', answer: '200' });
  assert.equal(retriesCount(db), 0);
  // a planted refusal that was tried again is not stopped
  const late = open(':memory:');
  late.outboundLog({ call: 'planted-refusal', target: 'self-check', event: 'planted', answer: 'tried again' });
  assert.equal(retriesCount(late), 1);
});

test('a go-around caller shows: two refused answers with no guard print more than 0', async () => {
  const db = open(':memory:');
  db.outboundLog({ call: 'planted-refusal', target: 'self-check', event: 'planted', answer: 'stopped' });
  for (let i = 0; i < 3; i++) await http(meta(db, { fetch: answer(403) }), 'https://x.test');
  assert.ok(retriesCount(db) >= 2, 'two past the first; the refusal itself has its alarm now');
});

test('the planted refusal runs through the live guard twice, is stopped, and raises no alarm and leaves no hold', async () => {
  const db = open(':memory:'), lines = [];
  assert.equal(await plantedRefusal(db, { log: m => lines.push(m) }), true);
  assert.match(lines[0], /second try was stopped \(1 call made\)/);
  assert.deepEqual(rows(db).map(r => [r.event, r.answer]), [['planted', 'stopped']]);
  assert.deepEqual(db.alarms(), []);
  assert.deepEqual(db.kvKeys('refusal'), []);
  assert.equal(await plantedRefusal(db, { log: () => {} }), true, 'the next run starts clean');
  assert.equal(retriesCount(db), 0);
});

test('rows older than 7 days go, except the last refusal of a call still refused', () => {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  const day = 24 * 3600_000;
  db.outboundLog({ call: 'a', target: 'x', event: 'refused', answer: '403' });
  db.outboundLog({ call: 'a', target: 'x', event: 'refused', answer: '403' });
  db.outboundLog({ call: 'b', target: 'x', event: 'refused', answer: '403' });
  db.outboundLog({ call: 'b', target: 'x', event: 'good', answer: '200' });
  t += 8 * day;
  db.outboundLog({ call: 'c', target: 'x', event: 'refused', answer: '403' });
  assert.equal(db.outboundPrune(t - 7 * day), 3);
  assert.deepEqual(rows(db).map(r => [r.call, r.event]), [['a', 'refused'], ['c', 'refused']]);
});

test('alarms check retries prints the number from the command line, and 1 or more while the engine is paused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-retries-')), bin = join(process.cwd(), 'bin', 'of.mjs'), env = { ...process.env };
  delete env.OF_PORT;
  const sh = promisify(execFile);
  await sh(process.execPath, [bin, 'init', join(dir, 'c')], { env });
  const cfgFile = join(dir, 'c', 'outcome-factory.json'), cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
  mkdirSync(join(dir, 'c', 'state'), { recursive: true });
  const db = open(join(dir, 'c', cfg.db));
  db.outboundLog({ call: 'planted-refusal', target: 'self-check', event: 'planted', answer: 'stopped' });
  db.close();
  const say = () => sh(process.execPath, [bin, 'alarms', 'check', 'retries', '--config', cfgFile], { env }).then(r => Number(r.stdout.trim()));
  assert.equal(await say(), 0);
  writeFileSync(cfgFile, JSON.stringify({ ...cfg, paused: true }));
  assert.ok(await say() >= 1);
});

test('a refusal with no alarm raises one when the call is still held, and is closed when the call is no longer made', () => {
  const db = open(':memory:');
  db.outboundLog({ call: 'planted-refusal', target: 'self-check', event: 'planted', answer: 'stopped' });
  db.outboundLog({ call: 'required-checks', target: 'o/held', event: 'refused', answer: '403' });
  db.kv('refusal:required-checks:o/held', 'x');
  db.outboundLog({ call: 'runner-watch', target: 'o/gone', event: 'refused', answer: '403' });
  db.outboundLog({ call: 'github-poll', target: 'o/ok', event: 'refused', answer: '404' });
  db.outboundLog({ call: 'github-poll', target: 'o/ok', event: 'good', answer: '200' });
  assert.equal(retriesCount(db), 2, 'two refusals with no alarm');
  assert.equal(settleRefused(db), 2);
  const a = db.alarms().find(x => x.key === 'engine:refused:required-checks:o/held');
  assert.match(a.text, /required-checks of o\/held was refused: answered 403/);
  assert.equal(db.outboundLogs().at(-1).why, 'call stopped');
  assert.equal(retriesCount(db), 0, 'the held call is covered by its alarm and the stopped call is closed');
  assert.equal(settleRefused(db), 0, 'safe to repeat');
});

test('a target left out of the settings gets a closing row and an alarm that stands is left alone', () => {
  const db = open(':memory:');
  db.outboundLog({ call: 'planted-refusal', target: 'self-check', event: 'planted', answer: 'stopped' });
  db.outboundLog({ call: 'runner-watch', target: 'o/a', event: 'refused', answer: '403' });
  db.kv('refusal:runner-watch:o/a', 'x');
  pruneRefused(db, 'runner-watch', []);
  assert.deepEqual(db.outboundLogs().at(-1).event, 'good');
  assert.equal(retriesCount(db), 0);
  db.outboundLog({ call: 'strays', target: 'o/b', event: 'refused', answer: '403' });
  db.alarm({ key: 'engine:refused:strays:o/b', text: 'strays of o/b was refused: answered 403.' });
  assert.equal(settleRefused(db), 0);
  assert.equal(retriesCount(db), 0);
});

test('a good answer reads one row of the log, never the whole log of its call', async () => {
  const db = open(':memory:');
  for (let i = 0; i < 50; i++) db.outboundLog({ call: 'poll', target: `o/${i}`, signIn: 'login', event: 'good' });
  let reads = 0;
  const watched = new Proxy(db, { get: (t, k) => (k === 'outboundLogs' ? (...a) => (reads++, t.outboundLogs(...a)) : t[k]) });
  await http(meta(watched, { fetch: answer(403) }), 'https://x.test/a');
  await http(meta(watched, { fetch: answer(200) }), 'https://x.test/a');
  assert.equal(reads, 0, 'the log is not read whole');
  assert.equal(rows(db).at(-1).event, 'good', 'the refusal still ends with a good row');
  assert.equal(db.outboundLast('poll', 'o/a'), 'good');
});
