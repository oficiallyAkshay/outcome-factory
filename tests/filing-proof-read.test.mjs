// What a session learns at the filing door about its new proofs (src/filing-read.mjs): each is read once, a window is refused, a list
// with no named rows gets a note, and a ticket wait its outcome already holds is named as one. A fake shell reads; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';
import { readProofs } from '../src/filing-read.mjs';
import { remoteDoor } from '../src/remote-door.mjs';
import { local } from '../adapters/tracker/local.mjs';

const lanes = [{ id: 'of', key: 'repo', values: ['r'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1 }];
const failed = err => () => { throw Object.assign(new Error(`/bin/sh exited 1: ${err}`), { code: 1, out: '', err }); };
const proof = (command, o = {}) => ({ measure: 'pages that load', target: { comparison: '>=', number: 5, unit: 'count' }, window: null, trigger: { type: 'clock', every: 15, unit: 'minutes' },
  source: { type: 'command', command, read: 'the number', select: 'number' }, readOn: 'engine Mac', ...o });
const plan = (p, o = {}) => ({ key: 'read', outcome: { title: 'Parent: the pages load', goal: 'Every page loads.', lines: ['Pages load\nEach page loads.'], proofs: [{ line: 1, proof: p }] },
  tickets: [{ key: 'a', title: 'Load the pages', body: 'b', done: ['The pages load, with a test.'], repo: 'r', line: 1 }], fates: [], ...o });

async function engine(answers = {}, seed = () => {}) {
  const db = open(), reads = [];
  seed(db);
  const shell = async command => { reads.push(command); return (answers[command] ?? (() => '1\n'))(); };
  const srv = createApi(db, { tracker: local({ db }), lanes, repos: { r: {} }, token: 'made-up', proofCtx: { shell }, log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const send = async (p, headers = {}) => { const r = await fetch(`${url}/api/filing`, { method: 'POST', headers: { authorization: 'Bearer made-up', 'content-type': 'application/json', ...headers }, body: JSON.stringify(p) }); return { ...(await r.json()), http: r.status }; };
  return { db, reads, url, send, stop: () => srv.close() };
}
const texts = list => list.map(x => x.text).join('\n');
// One send of a plan with one command proof, and what it left on the board.
async function once(p, answer) {
  const e = await engine(answer ? { [p.source.command]: answer } : {});
  try { const r = await e.send(plan(p)); return { ...r, reads: e.reads.length, filed: e.db.tickets().length }; } finally { e.stop(); }
}

test('a proof code cannot read is a fault that names the line, the reason and the fix, and nothing is written', async () => {
  const made = 'made-up-'.repeat(3); // no real key: a value after the word the screen looks for
  const r = await once(proof('count-pages'), failed(`count-pages: no such page list, ${'to' + 'ken'}=${made}`));
  assert.equal(r.http, 422);
  assert.equal(r.filed, 0);
  assert.match(texts(r.faults), /line 1 \("Pages load"\): its proof could not be read at filing: .*no such page list.*only <n> of <m> <things> have <run> yet/);
  assert.ok(!JSON.stringify(r).includes(made));
});

test('a value files; one that already meets the target says so', async () => {
  const low = await once(proof('low'), () => '1\n');
  assert.deepEqual([low.http, low.reads, texts(low.notes)], [200, 1, '']);
  const high = await once(proof('high'), () => '9\n');
  assert.equal(high.http, 200);
  assert.match(texts(high.notes), /reads 9 and meets the target, so the line reads met on the day it is filed: check that it can fail/);
});

test('the waiting sentence and a fault that is not the plan\'s file with a note', async () => {
  const waiting = await once(proof('w'), failed('only 0 of 4 pages have loaded yet'));
  assert.equal(waiting.http, 200, texts(waiting.faults));
  assert.match(texts(waiting.notes), /its proof is still waiting: only 0 of 4 pages have loaded yet$/);
  for (const why of ['HTTP 502 Bad Gateway', 'API rate limit exceeded', 'could not resolve host: example.test']) {
    const r = await once(proof('n'), failed(why));
    assert.equal(r.http, 200, texts(r.faults));
    assert.match(texts(r.notes), new RegExp(`not read at filing: .*${why}`));
  }
  const away = await readProofs([{ line: 1, title: 'Pages load', proof: proof('e') }], async () => ({ unread: true, code: 'other-machine', reason: 'the source is read on dev Mac, not on this machine' }));
  assert.deepEqual(away.faults, []);
  assert.match(away.notes[0], /not read at filing: the source is read on dev Mac/);
});

test('the whole step stops at its limit, and a read that is late is no fault', async () => {
  const x = { line: 1, title: 'Pages load', proof: proof('slow') };
  const r = await readProofs([x, { ...x, line: 2 }], () => new Promise(() => {}), { limit: 20 });
  assert.deepEqual(r.faults, []);
  assert.equal(r.notes.length, 2);
  assert.match(r.notes[0], /not read at filing: the read timed out/);
});

test('the same plan sent again reads nothing and is not refused', async () => {
  let n = 0;
  const e = await engine({ once: () => (n++ ? failed('gone')() : '1\n') });
  try {
    assert.equal((await e.send(plan(proof('once')))).http, 200);
    const again = await e.send(plan(proof('once')));
    assert.equal(again.http, 200, texts(again.faults));
    assert.equal(e.reads.length, 1);
  } finally { e.stop(); }
});

test('a plan the engine sends for a run is filed as before: no read, no window fault', async () => {
  const e = await engine({ x: failed('gone') });
  try {
    const p = plan(proof('x', { window: { count: 1, unit: 'days', reason: 'it must hold' } }));
    const door = remoteDoor({ ownRun: true, running: async () => ({ url: e.url, token: 'made-up' }) });
    const r = await door(p);
    assert.equal(r.status, 'filed', texts(r.faults));
    assert.equal(e.reads.length, 0);
  } finally { e.stop(); }
});

test('a window is refused unless the proof is watch only', async () => {
  const window = { count: 7, unit: 'days', reason: 'it must hold' };
  const r = await once(proof('v', { window }));
  assert.equal(r.http, 422);
  assert.match(texts(r.faults), /line 1 .*has a window measured in time.*one number against a limit, or a number that climbs and falls to 0 at a fault/);
  assert.equal(r.reads, 0, 'no read while another fault stands');
  assert.equal((await once(proof('v', { window, watchOnly: true }))).http, 200);
});

test('a command that prints JSON with no named rows gets a note', async () => {
  const source = { type: 'command', command: 'j', read: 'pages', select: 'field:done' };
  const r = await once(proof('j', { source }), () => '{"done":1}');
  assert.equal(r.http, 200, texts(r.faults));
  assert.match(texts(r.notes), /names no rows: give "items" so the panel shows which ones failed/);
  const named = await once(proof('j', { source, items: { path: 'rows', name: 'name', ok: 'ok' } }), () => '{"done":1,"rows":[]}');
  assert.doesNotMatch(texts(named.notes), /names no rows/);
});

test('a ticket that waits on what its outcome already waits for is told to drop it', async () => {
  const other = { id: 'O-5', source: 't', title: 'Parent: first work', body: '## Done when\n\n- Work done\n      It is done.\n', job: 'review', intent: 'open', labels: ['stream:of'], repo: 'r' };
  const e = await engine({}, db => db.upsertTicket(other));
  try {
    const p = plan(proof('low'), { fates: [{ outcome: 'O-5', fate: 'blocks' }] });
    p.outcome.stream = 'of';
    p.tickets[0].blockers = ['O-5'];
    const r = await e.send(p);
    assert.equal(r.http, 422);
    assert.match(texts(r.faults), /waits on O-5, which its outcome already waits for: .*remove O-5 from the ticket's blockers/);
    e.db.upsertTicket({ id: 'O-6', source: 't', title: 'Parent: second work', body: other.body, job: 'review', intent: 'open', labels: ['stream:of'], repo: 'r', blockers: ['O-5'] });
    const into = await e.send({ into: 'O-6', tickets: [{ title: 'Next', body: 'b', done: ['Done, with a test.'], repo: 'r', line: 1, blockers: ['O-5'] }] });
    assert.match(texts(into.faults), /waits on O-5, which its outcome already waits for/);
  } finally { e.stop(); }
});

test('the front waits longer for a filing than for any other call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-fr-')), socket = join(dir, 'engine.sock');
  const slow = createServer((req, res) => {
    const t = setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }, 500);
    res.on('close', () => clearTimeout(t));
  });
  await new Promise(ok => slow.listen(socket, ok));
  const front = createFront({ socket, token: 'made-up', silentMs: 200, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  try {
    const post = path => fetch(`http://127.0.0.1:${front.address().port}${path}`, { method: 'POST', headers: { authorization: 'Bearer made-up' }, body: '{}' });
    assert.equal((await post('/api/filing')).status, 200);
    assert.equal((await post('/api/goals')).status, 503);
  } finally {
    const closed = new Promise(ok => front.close(ok));
    front.closeAllConnections?.(); slow.closeAllConnections(); slow.close();
    await closed; rmSync(dir, { recursive: true, force: true });
  }
});
