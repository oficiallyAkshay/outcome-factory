// A proof with no selector files one fix ticket for the whole board, to the engine repository, with no repository question
// (src/fixes.mjs unread, src/proof-unread.mjs fileUnreadFix).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileUnreadFix } from '../src/proof-unread.mjs';
import { writeReasons } from '../src/proof-write.mjs';
import { scheduleProofs } from '../src/proof-schedule.mjs';
import { readDue } from '../src/proof-read.mjs';

const MIN = 60_000, T0 = Date.UTC(2026, 11, 23, 12);
const proof = { target: { comparison: '>=', number: 1, unit: 'count' }, window: null, trigger: { type: 'clock', every: 5, unit: 'minutes' },
  source: { type: 'board-query', read: 'one number' }, readOn: 'engine Mac' };

function world(clock = { now: T0 }) {
  const db = open(':memory:', { now: () => clock.now });
  const adapters = { tracker: local({ db }), repos: ['engine', 'app', 'site'], repoInfo: { engine: { github: 'acme/outcome-factory' }, app: { github: 'acme/app' }, site: { github: 'acme/site' } } };
  for (const o of ['P1', 'P2']) {
    db.upsertTicket({ id: o, source: 's', job: 'review', intent: 'open', title: o, body: `## Done when\n- Line of ${o} [l]` });
    db.setTypedProof(o, 1, proof);
  }
  const unread = (o, code = 'no-selector') => { for (const m of [0, 10, 20, 30, 40, 50]) db.addCheckIns(o, 1, [{ unread: true, code, reason: 'no selector', made: T0 + m * MIN, began: T0 + m * MIN }]); };
  return { db, adapters, unread, l: o => db.lines(o)[0] };
}
const file = (w, o, run, into = null) => fileUnreadFix(w.db, w.adapters, o, w.l(o), run, 'engine Mac', into);

test('no-selector files one ticket for the whole board; a line of another outcome joins it', async () => {
  const w = world(); w.unread('P1'); w.unread('P2');
  const a = await file(w, 'P1', 'r1'), b = await file(w, 'P2', 'r2');
  assert.equal(a, b, 'one open ticket for both outcomes');
  assert.match(w.db.ticket(a).body, /P1 line 1/);
  assert.deepEqual(w.db.tickets().filter(t => /^Fix: proofs/.test(t.title ?? '')).length, 1);
  assert.deepEqual(w.db.entries(a, 'finding').filter(e => /Also covers/.test(e.body.text) && /P2 line 1/.test(e.body.text)).length, 1, 'the join says so once');
  await file(w, 'P2', 'r3');
  assert.equal(w.db.entries(a, 'finding').filter(e => /Also covers/.test(e.body.text)).length, 1, 'the same line joins once');
});

test('the ticket gets the engine repository and no question, whatever repositories the lines of its outcome name', async () => {
  for (const repos of [[], ['app'], ['app', 'site']]) {
    const w = world(); w.unread('P1');
    repos.forEach((r, i) => w.db.upsertTicket({ id: `W${i}`, source: 's', job: 'build', intent: 'closed', title: `W${i}`, parent: 'P1', repo: r, line: 1 }));
    const id = await file(w, 'P1', 'r1');
    assert.equal(w.db.ticket(id).repo, 'engine', `lines naming ${repos.length} repositories`);
  }
  const w = world(); w.unread('P1');
  assert.equal(w.db.ticket(await file(w, 'P1', 'r1', { repo: 'site' })).repo, 'site', 'the config names the engine repository');
});

test('another cause also gets a repository: the one its lines name, else the engine', async () => {
  const w = world(); w.unread('P1', 'script-missing'); w.unread('P2', 'script-missing');
  w.db.upsertTicket({ id: 'W', source: 's', job: 'build', intent: 'closed', title: 'W', parent: 'P1', repo: 'app', line: 1 });
  assert.equal(w.db.ticket(await file(w, 'P1', 'r1')).repo, 'app');
  assert.equal(w.db.ticket(await file(w, 'P2', 'r2')).repo, 'engine');
});

test('a line whose record says why it stays files no ticket and its check says so', async () => {
  const w = world(); w.unread('P1');
  writeReasons(w.db, 'P1', [{ line: 1, reason: 'the board-query source stays: no selector fits it' }], ['Line of P1 [l]']);
  assert.equal(await file(w, 'P1', 'r1'), null);
  assert.equal(w.db.tickets().filter(t => /^Fix:/.test(t.title ?? '')).length, 0);
  // a reason that names neither the source type nor the selector does not exempt the line
  writeReasons(w.db, 'P1', [{ line: 1, reason: 'merged code alone shows it' }], ['Line of P1 [l]']);
  assert.ok(await file(w, 'P1', 'r2'));
});

test('the read of a line that stays says so on the line', async () => {
  const clock = { now: T0 }, w = world(clock);
  writeReasons(w.db, 'P1', [{ line: 1, reason: 'the board-query source stays: no selector fits it' }], ['Line of P1 [l]']);
  scheduleProofs(w.db);
  assert.ok((clock.now = T0 + 10 * MIN, scheduleProofs(w.db).length), 'the line is due');
  const due = await readDue(w.db, w.db.ticket('P1'), { run: 'r', sync: async () => ({}), ctx: {} });
  const c = due.coded.find(x => x.line === 1)?.checkIn;
  assert.equal(c?.code, 'no-selector');
  assert.match(c.reason, /stays without a selector.*waits for the conversion/);
});
