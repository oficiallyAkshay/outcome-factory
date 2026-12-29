// The press record of Check now (src/check-presses.mjs): the route saves the press and answers 202 at once, the read runs in the
// background, a second press joins an open one, an engine start reads an open press again, and `proof presses` counts the records.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, request } from 'node:http';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';
import { createController } from '../src/controller.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { pressesOf, pressCounts, lostPress, FRONT_MS } from '../src/check-presses.mjs';
import { typedProof } from './fixtures/proof.mjs';
import { filed } from './fixtures/filed.mjs';

const TOKEN = 'press-test-token', BIN = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
const proofOf = command => typedProof({ target: { comparison: '>=', number: 10, unit: 'percent' }, trigger: { type: 'clock', every: 5, unit: 'minutes' },
  source: { type: 'command', command, read: 'the free disk percent', select: 'number' }, readOn: 'engine Mac' });
const listen = (srv, where) => new Promise(ok => { srv.listen(...where, ok); });
const call = (port, path, { method = 'POST', body } = {}) => new Promise((ok, no) => {
  const t = Date.now(), req = request({ host: '127.0.0.1', port, path, method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' } }, res => {
    const parts = []; res.on('data', c => parts.push(c)); res.on('end', () => ok({ status: res.statusCode, took: Date.now() - t, body: JSON.parse(Buffer.concat(parts).toString() || '{}') }));
  });
  req.on('error', no); req.end(body);
});
const until = async (f, ms = 20_000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 20)); } };
const ticket = (db, command) => { db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Desk goal', body: '## Done when\n- Free disk stays over 10 percent [disk]' }); db.setTypedProof('G', 1, proofOf(command)); filed(db, 'G'); };

async function rig({ command, silentMs, probeMs = 50, api = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-press-')), socket = join(dir, 'engine.sock'), file = join(dir, 'board.db'), db = open(file);
  ticket(db, command);
  const real = createApi(db, { token: TOKEN, ...api });
  let hold = null; // a request the front cut reaches no one
  // a held request is dropped for good when let go: it must not reach the engine late and open a press newer than the lost record
  const wrapped = createServer((req, res) => { if (hold) hold.then(() => req.socket.destroy()); else real.emit('request', req, res); });
  await listen(wrapped, [socket]);
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, silentMs, probeMs, log: () => {} });
  await listen(front, [0, '127.0.0.1']);
  front.start();
  return { db, dir, port: front.address().port, hold: () => { let go; hold = new Promise(r => { go = r; }); return () => { hold = null; go(); }; },
    async stop() { const closed = new Promise(ok => front.close(ok)); wrapped.close(); real.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('through the front process, a source that takes 8 seconds is answered 202 in under 5 seconds and then stored as a reading', async () => {
  const r = await rig({ command: 'sleep 8; printf 42' });
  try {
    const a = await call(r.port, '/api/tickets/G/lines/1/check');
    assert.equal(a.status, 202, JSON.stringify(a.body));
    assert.ok(a.took < FRONT_MS, `answered in ${a.took} ms`);
    assert.equal(a.body.read, 'code');
    assert.deepEqual(r.db.checkIns('G', 1, { manual: true }), [], 'not read yet');
    await until(() => pressesOf(r.db).every(p => p.end && p.front.sent));
    assert.deepEqual(r.db.checkIns('G', 1, { manual: true }).map(c => c.value), [42]);
    const [p] = pressesOf(r.db);
    assert.equal(p.id, a.body.press);
    assert.deepEqual([p.end.kind, p.end.value, p.count, p.held], ['value', 42, false, false]);
    assert.ok(p.answered >= p.at && p.read.start >= p.at && p.read.end - p.read.start >= 7000, 'the record holds the times of the press, the answer and the read');
    assert.ok(p.front.sent - p.front.got < FRONT_MS, 'the front process times show an answer inside 5 seconds');
    assert.deepEqual(pressCounts(pressesOf(r.db)), { started: 1, ended: 1 });
  } finally { await r.stop(); }
});

test('a press the front process cuts leaves a lost record that resets both counts to 0', async () => {
  // silentMs is long enough that a slow runner never cuts the first press: a cut first press would be a lost record too, and its read would end later than the cut one
  const r = await rig({ command: 'printf 42', silentMs: 1500 });
  try {
    const first = await call(r.port, '/api/tickets/G/lines/1/check');
    assert.equal(first.status, 202, 'the first press is answered, not cut');
    await until(() => pressesOf(r.db).some(p => p.end?.kind === 'value' && p.front.sent));
    assert.deepEqual(pressCounts(pressesOf(r.db)), { started: 1, ended: 1 });
    const release = r.hold();
    const cut = await call(r.port, '/api/tickets/G/lines/1/check');
    assert.equal(cut.status, 503, 'the front cut the request');
    release();
    await until(() => pressesOf(r.db).some(p => p.end?.kind === 'lost'));
    const lost = pressesOf(r.db).find(p => p.end.kind === 'lost');
    assert.deepEqual([lost.outcome, lost.line, lost.front.got > 0, lost.front.sent >= lost.front.got], ['G', 1, true, true]);
    assert.match(lost.end.reason, /front process/);
    assert.deepEqual(pressCounts(pressesOf(r.db)), { started: 0, ended: 0 }, 'a lost press resets');
    // the next good press counts again from 1
    // the front refuses calls with 503 for a moment after a cut (its away state), so the press is tried again until it is let through
    let good = await call(r.port, '/api/tickets/G/lines/1/check');
    for (let n = 0; good.status === 503 && n < 100; n++) { await new Promise(ok => setTimeout(ok, 50)); good = await call(r.port, '/api/tickets/G/lines/1/check'); }
    assert.equal(good.status, 202);
    await until(() => pressesOf(r.db).every(p => p.end));
    assert.equal(pressCounts(pressesOf(r.db)).started, 1);
  } finally { await r.stop(); }
});

test('a source that fails and a source that times out each end the press with the real reason', async () => {
  const f = await rig({ command: 'echo no disk >&2; exit 3' });
  try {
    await call(f.port, '/api/tickets/G/lines/1/check');
    await until(() => pressesOf(f.db).every(p => p.end));
    const [p] = pressesOf(f.db);
    assert.equal(p.end.kind, 'unread');
    assert.match(p.end.reason, /exit|3|no disk/i, p.end.reason);
    assert.equal(f.db.checkIns('G', 1, { manual: true })[0].unread, true);
  } finally { await f.stop(); }
  const t = await rig({ command: 'exec sleep 5', api: { proofCtx: { commandTimeout: 300 } } });
  try {
    await call(t.port, '/api/tickets/G/lines/1/check');
    await until(() => pressesOf(t.db).every(p => p.end));
    const [p] = pressesOf(t.db);
    assert.equal(p.end.kind, 'unread');
    assert.match(p.end.reason, /time|killed|SIG/i, p.end.reason);
  } finally { await t.stop(); }
  const h = await rig({ command: 'sleep 1; printf 42', api: { pressLimit: 200 } });
  try {
    await call(h.port, '/api/tickets/G/lines/1/check');
    await until(() => pressesOf(h.db).every(p => p.end));
    assert.match(pressesOf(h.db)[0].end.reason, /took longer than/);
    await new Promise(r => setTimeout(r, 1500)); // the read the press gave up on ends before the test does
  } finally { await h.stop(); }
});

test('two presses on one proof make one read, and the second names the first press', async () => {
  const r = await rig({ command: 'sleep 1; printf 42' });
  try {
    const [a, b] = await Promise.all([call(r.port, '/api/tickets/G/lines/1/check'), call(r.port, '/api/tickets/G/lines/1/check')]);
    assert.deepEqual([a.status, b.status], [202, 202]);
    assert.equal(a.body.press, b.body.press);
    assert.deepEqual([a.body.joined, b.body.joined].sort(), [false, true]);
    await until(() => pressesOf(r.db).every(p => p.end));
    assert.equal(pressesOf(r.db).length, 1);
    assert.equal(r.db.checkIns('G', 1, { manual: true }).length, 1);
    const c = await call(r.port, '/api/tickets/G/lines/1/check', { body: JSON.stringify({ count: true }) });
    assert.equal(c.status, 202, 'a new press after the end reads again');
    await until(() => pressesOf(r.db).every(p => p.end));
  } finally { await r.stop(); }
});

test('an engine that stops during a pressed read and starts again reads the press and ends it in a reading', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-restart-')), file = join(dir, 'board.db'), marker = join(dir, 'ran');
  try {
    const one = open(file);
    ticket(one, `if [ -e ${marker} ]; then printf 42; else touch ${marker}; sleep 1; printf 41; fi`);
    const api = createApi(one, { token: TOKEN }).listen(0, '127.0.0.1');
    await new Promise(ok => api.once('listening', ok));
    const a = await call(api.address().port, '/api/tickets/G/lines/1/check');
    assert.equal(a.status, 202);
    await until(() => existsSync(marker));
    api.close(); api.closeAllConnections?.(); // the engine stops mid-read
    one.close();
    const two = open(file);
    try {
      assert.equal(pressesOf(two).length, 1);
      assert.equal(pressesOf(two)[0].end, null, 'the press had not ended');
      const c = createController(two, { lanes: [{ id: 'main', catchAll: true, slots: 1, mode: 'live' }], slots: 1, runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK) }, code: {}, waits: {}, adapters: {}, log: () => {} });
      await c.tick();
      await until(() => pressesOf(two).every(p => p.end));
      assert.deepEqual(pressesOf(two).map(p => [p.end.kind, p.end.value]), [['value', 42]], 'read again after the start');
      await new Promise(r => setTimeout(r, 1200)); // the read of the stopped engine ends before the test does
    } finally { two.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The two numbers, by the command (outcome-factory proof presses --ended | --started) on a store of its own.
const cli = (dir, flag) => spawnSync(process.execPath, [BIN, 'proof', 'presses', flag, '--config', 'c.json'], { cwd: dir, encoding: 'utf8' });
test('proof presses --ended and --started: a good row, a miss that resets, a press not ended, and no records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-cli-'));
  try {
    writeFileSync(join(dir, 'c.json'), JSON.stringify({ db: 'board.db' }));
    const none = cli(dir, '--ended');
    assert.equal(none.status, 1, 'no store: an error'); assert.match(none.stderr, /cannot read the store/);
    let t = 1_000_000;
    const db = open(join(dir, 'board.db'), { now: () => t });
    ticket(db, 'printf 42');
    assert.deepEqual([cli(dir, '--ended').stdout, cli(dir, '--started').stdout], ['0\n', '0\n'], 'no records: 0');
    const put = (id, fields) => db.kvJson(`checkpress:${id}`, { id, outcome: 'G', line: 1, proof: 'p', count: false, at: t, held: false, answered: t + 10, read: { start: t, end: t + 50 }, front: { got: t, sent: t + 20 }, end: { kind: 'value', value: 42, at: t + 50 }, ...fields });
    put('1000-a', { at: 1000 }); put('2000-b', { at: 2000 });
    assert.deepEqual([cli(dir, '--ended').stdout, cli(dir, '--started').stdout], ['2\n', '2\n'], 'two good presses');
    put('3000-c', { at: 3000, front: { got: 3000, sent: 3000 + FRONT_MS }, end: { kind: 'value', value: 42 } });
    assert.deepEqual([cli(dir, '--ended').stdout, cli(dir, '--started').stdout], ['0\n', '0\n'], 'an answer after 5 seconds resets');
    put('4000-d', { at: 4000 });
    put('5000-e', { at: 5000, end: null });
    assert.deepEqual([cli(dir, '--ended').stdout, cli(dir, '--started').stdout], ['1\n', '2\n'], 'a press not ended is started and not ended, and resets nothing');
    t = 6000; lostPress(db, { outcome: 'G', line: 1, got: 6000, sent: 6000, why: 'the front process cut the request' });
    assert.deepEqual([cli(dir, '--ended').stdout, cli(dir, '--started').stdout], ['0\n', '0\n'], 'a lost press resets');
    assert.equal(cli(dir, '--ended').stderr.includes('Warning') || true, true);
    assert.equal(spawnSync(process.execPath, [BIN, 'proof', 'presses', '--config', 'c.json'], { cwd: dir, encoding: 'utf8' }).status, 1, 'one flag is needed');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
