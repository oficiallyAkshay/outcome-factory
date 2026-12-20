// One filing check in the engine (src/filing-check.mjs): every rule returns its fault as data, GET /api/filing/check/:outcome
// answers it on the live board, and scripts/check-filing.mjs <outcome id> prints the same faults.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { checkFiling, looseFaults } from '../src/filing-check.mjs';

const script = fileURLToPath(new URL('../scripts/check-filing.mjs', import.meta.url));
const body = '## Done when\n\n- Waits are visible\n      A held ticket shows what it waits on.\n- Questions are named\n      A ticket waiting on you shows its question.\n';
const kidBody = 'Change.\n\n## Done when\n\n- It shows, with a test.\n';
const head = { id: 'O-1', title: 'Parent: you see why', body };
const kid = (id, line, o = {}) => ({ id, title: `Do ${id}`, body: kidBody, intent: 'open', labels: ['repo:r'], line, ...o });
const LIVE = { id: 'of', mode: 'live' };
const ctx = (o = {}) => ({ streamOf: () => LIVE, repos: ['r'], labels: ['repo:r'], team: 'OSS', ...o });
const rules = r => r.faults.map(f => `${f.ticket} ${f.rule}`);

test('a fully filed outcome passes', () => {
  assert.deepEqual(checkFiling(head, [kid('A', 1), kid('B', 2)], ctx()), { outcome: 'O-1', ok: true, faults: [], notes: [] });
});

test('an outcome with no ticket fails and names each line', () => {
  const r = checkFiling(head, [], ctx());
  assert.equal(r.ok, false);
  assert.deepEqual(r.faults.map(f => [f.rule, f.line, f.text]), [
    ['line-ticket', 1, 'line 1 "Waits are visible" has no session ticket'],
    ['line-ticket', 2, 'line 2 "Questions are named" has no session ticket'],
  ]);
});

test("a line only the engine's own ticket serves has no session ticket", () => {
  assert.deepEqual(rules(checkFiling(head, [kid('A', 1), kid('E', 2, { title: 'Make this true: Questions are named' })], ctx())), ['O-1 line-ticket']);
});

test('a ticket with two repository labels, or one that serves two lines, is a fault', () => {
  assert.deepEqual(rules(checkFiling(head, [kid('A', [1, 2], { labels: ['repo:r', 'repo:s'] })], ctx())), ['A serves', 'A repository']);
});

test('a repository with no key in the config, and a label the team lacks, are faults', () => {
  const r = checkFiling(head, [kid('A', 1, { labels: ['repo:x'] }), kid('B', 2)], ctx({ labels: ['repo:r'] }));
  assert.deepEqual(rules(r), ['A repo-key', 'A repo-label']);
  assert.match(r.faults[1].text, /label repo:x is missing on team OSS/);
});

test('a ticket in Backlog, or in no work stream, cannot run and is a fault; a blocker or a stop sign is not', () => {
  const r = checkFiling(head, [kid('A', 1, { intent: 'held', unmapped: 'Backlog' }), kid('B', 2, { blockers: ['A'], signed: true })], ctx({ streamOf: t => (t.id === 'B' ? null : LIVE) }));
  assert.deepEqual(rules(r), ['A held', 'B stream']);
  assert.deepEqual(rules(checkFiling(head, [kid('A', 1), kid('B', 2, { blockers: ['A'], signed: true })], ctx())), []);
});

test('an outcome in a work stream that is off passes, with a note', () => {
  const r = checkFiling(head, [kid('A', 1), kid('B', 2)], ctx({ streamOf: () => ({ id: 'of', mode: 'off' }) }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.notes, [{ ticket: 'O-1', rule: 'stream-off', text: 'work stream of is off: nothing in it starts until it is live again' }]);
});

// The route on a real database and board, and the script against that same route: the same faults for the same outcome.
async function engine({ mode = 'live', down = false } = {}) {
  const db = open();
  db.upsertTicket({ id: 'O-1', source: 't', title: head.title, body, job: 'review', intent: 'open', labels: ['stream:of'] });
  db.upsertTicket({ id: 'A', source: 't', parent: 'O-1', outcome: 'O-1', title: 'Do A', body: kidBody, job: 'build', intent: 'open', repo: 'r', labels: ['repo:r', 'repo:s'], line: 1 });
  db.upsertTicket({ id: 'B', source: 't', parent: 'O-1', outcome: 'O-1', title: 'Make this true: Questions are named', body: kidBody, job: 'build', intent: 'open', repo: 'r', labels: ['repo:r'], line: 2 });
  db.upsertTicket({ id: 'L', source: 't', title: 'Loose work', body: kidBody, job: 'build', intent: 'open', labels: [] });
  const tracker = { async labels(team = 'OSS') { if (down) throw new Error('offline'); return { team, labels: ['repo:r'] }; } };
  const lanes = [{ id: 'of', key: 'repo', values: ['r'], slots: 1, mode }, { id: 'rest', catchAll: true, slots: 1 }];
  const srv = createApi(db, { tracker, lanes, repos: { r: {} }, token: 'made-up', log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

async function runScript(base, id) {
  const home = mkdtempSync(join(tmpdir(), 'of-check-'));
  mkdirSync(join(home, '.outcome-factory'));
  writeFileSync(join(home, '.outcome-factory/engine.json'), JSON.stringify({ url: base, token: 'made-up' }));
  const child = spawn(process.execPath, [script, id], { env: { ...process.env, HOME: home, USERPROFILE: home } });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  return { status: await new Promise(r => child.on('close', r)), out };
}

test('GET /api/filing/check/:outcome and the script return the same faults for the same outcome', async () => {
  const { srv, base } = await engine();
  try {
    const res = await fetch(`${base}/api/filing/check/O-1`, { headers: { authorization: 'Bearer made-up' } });
    const r = await res.json();
    assert.deepEqual(rules(r), ['O-1 line-ticket', 'A repository']);
    const run = await runScript(base, 'O-1');
    assert.equal(run.status, 1);
    assert.equal(run.out.trim(), r.faults.map(f => `${f.ticket}: ${f.text}`).join('\n'));
    const board = await runScript(base, '--board');
    assert.equal(board.status, 1);
    assert.equal(board.out.trim(), ['L: needs one repo: label, has 0', ...r.faults.map(f => `${f.ticket}: ${f.text}`)].join('\n'));
    assert.equal((await fetch(`${base}/api/filing/check/NONE`, { headers: { authorization: 'Bearer made-up' } })).status, 404);
  } finally { srv.close(); }
});

test('the route names a work stream that is off as a note', async () => {
  const { srv, base } = await engine({ mode: 'off' });
  try {
    const r = await (await fetch(`${base}/api/filing/check/O-1`, { headers: { authorization: 'Bearer made-up' } })).json();
    assert.deepEqual(r.notes.map(n => n.rule), ['stream-off']);
    assert.ok(!r.faults.some(f => f.rule === 'stream'));
  } finally { srv.close(); }
});

test('a work ticket outside any outcome needs one repository the engine runs', () => {
  assert.deepEqual(looseFaults({ id: 'L', labels: [] }).map(f => f.rule), ['repository']);
  assert.deepEqual(looseFaults({ id: 'L', labels: ['repo:x'] }).map(f => f.rule), ['repo-key']);
  assert.deepEqual(looseFaults({ id: 'L', labels: ['repo:r'], job: 'build' }), []);
  assert.deepEqual(looseFaults({ id: 'G', kind: 'gate' }), []);
});

test('the route answers 502 when the tracker does not answer', async () => {
  const { srv, base } = await engine({ down: true });
  try { assert.equal((await fetch(`${base}/api/filing/check/O-1`, { headers: { authorization: 'Bearer made-up' } })).status, 502); } finally { srv.close(); }
});
