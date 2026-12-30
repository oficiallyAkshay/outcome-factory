// A build on a cell has no `outcome-factory` command: it gives its filing plan in the result and the engine files it through the one
// ticket door (src/end-checks.mjs filePlan), before the build ends as done, with the receipt in the result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { END_CHECKS, walkEndChecks, GO } from '../src/end-checks.mjs';
import { missingOf } from '../src/build-findings.mjs';
import { parseResult, CONTRACT } from '../adapters/agent/result.mjs';

const lanes = [{ id: 'of', key: 'repo', values: ['r'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1 }];
const filePlan = END_CHECKS.find(f => f.name === 'filePlan');
const plan = (o = {}) => ({
  outcome: { title: 'Parent: a cell files its plan', goal: 'A build on a cell files its plan.', lines: [{ title: 'First part', detail: 'The first part is filed.' }, { title: 'Second part', detail: 'The second part is filed.' }], reasons: [{ line: 1, reason: 'A test shows it.' }, { line: 2, reason: 'A test shows it too.' }] },
  tickets: [
    { key: 'one', title: 'Build the first part', body: 'Build it.', done: ['The first part works, with a test.'], repo: 'r', line: 1 },
    { key: 'two', title: 'Build the second part', body: 'Build it.', done: ['The second part works, with a test.'], repo: 'r', line: 2 },
  ],
  fates: [],
  ...o,
});

function setup() {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Audit the thing', body: 'Audit.\n\n## Done when\n- The fixes are filed as tickets', job: 'build', intent: 'open', repo: 'r' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const srv = createApi(db, { tracker: local({ db }), agent: { complete: async () => JSON.stringify({ same: false, why: 'A test read: two faults.' }) }, lanes, repos: { r: {} }, token: 'made-up', log: () => {} });
  const sent = [];
  const mk = out => ({ db, run: 'r1', at: 'r1:build/make', step: { id: 'make', kind: 'agent' }, ticket: db.ticket('T-1'), adapters: { door: srv.door },
    out: { status: 'done', result: 'audited', ...out }, refuse: (key, text) => (sent.includes(key) ? false : (sent.push(key), text)) });
  return { db, mk, sent };
}
const heads = db => db.tickets().filter(t => /^Parent:/.test(t.title));

test('a build on a cell gives a plan of two tickets: the engine files both and the build ends as done with the receipt', async () => {
  const { db, mk } = setup();
  const c = mk({ filing: plan() });
  assert.deepEqual(await filePlan(c), GO);
  const [head] = heads(db);
  assert.ok(head, 'the outcome is filed');
  assert.deepEqual(db.children(head.id).map(k => k.line).sort(), [1, 2]);
  assert.equal(c.out.filing, undefined);
  assert.equal(c.out.status, 'done');
  assert.match(c.out.result, /^audited Filed the plan:\n/);
  assert.match(c.out.result, new RegExp(`done  outcome ${head.id}`));
  assert.equal((c.out.result.match(/done  ticket /g) ?? []).length, 2);
  assert.equal(c.out.filingReceipt.length, 3);
});

test('a plan with a fault goes back with the reason and nothing is filed', async () => {
  const { db, mk } = setup();
  const bad = plan({ tickets: [{ key: 'one', title: 'Build the first part', body: 'Build it.', repo: 'r', line: 1 }, { key: 'one', title: 'Same key', repo: 'r', line: 2 }] });
  const a = await filePlan(mk({ filing: bad }));
  assert.match(a.back.key, /^filing:r1:build\/make:/);
  assert.match(a.back.text, /refused your filing plan and filed nothing: .*two tickets have the key one/);
  assert.equal(heads(db).length, 0);
  assert.equal(db.tickets().length, 1);
  const shape = await filePlan(mk({ filing: 'a plan' }));
  assert.match(shape.back.text, /not a plan object/);
});

test('the same run gives its plan twice and the tickets are filed once, with the same receipt', async () => {
  const { db, mk } = setup();
  const first = mk({ filing: plan() }), second = mk({ filing: plan() });
  await filePlan(first);
  const before = db.tickets().length;
  await filePlan(second);
  assert.equal(db.tickets().length, before);
  assert.equal(heads(db).length, 1);
  assert.equal(second.out.result, first.out.result);
});

test('a plan from a build whose ticket does not file goes back once with the reason, and is dropped when it comes again', async () => {
  const { db, mk } = setup();
  db.upsertTicket({ id: 'T-1', source: 'test', body: 'Build it.\n\n## Done when\n- The page loads' });
  const a = await filePlan(mk({ filing: plan() }));
  assert.match(a.back.text, /The reviews file/);
  db.addEntry({ ticket: 'T-1', kind: 'instruction', key: a.back.key, body: { text: a.back.text } });
  const c = mk({ filing: plan() });
  Object.assign(c, { sid: 'build/make' });
  assert.deepEqual(await filePlan(c), GO, 'no review reads this ticket: its titles are kept on it, and it never waits for them');
  assert.deepEqual(missingOf(db, 'T-1').missing.map(m => m.part), ['Build the first part', 'Build the second part']);
  assert.equal(c.out.filing, undefined);
  assert.equal(db.tickets().length, 1, 'nothing is filed');
  assert.ok(db.entries('T-1', 'note').some(e => /filed nothing/.test(e.body.text)));
});

test('a result with no plan is left as it is, and a walk of the list ends done', async () => {
  const { mk } = setup();
  const c = mk({});
  assert.deepEqual(await filePlan(c), GO);
  assert.equal(c.out.result, 'audited');
});

test('the words every build gets and the result schema name the plan', () => {
  assert.match(CONTRACT, /no `outcome-factory` command, give the filing plan in the RESULT line as "filing"/);
  const got = parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'x', filing: plan() })}`);
  assert.equal(got.filing.tickets.length, 2);
});

test('a filing plan on an engine with no ticket door fails with its own cause code', async () => {
  const { mk } = setup();
  const c = mk({ filing: plan() });
  c.adapters = {};
  const r = await filePlan(c);
  assert.equal(r.fail.faultCause, 'no-filing-door');
});

test('a job process has a ticket door that files through the serving engine, so a build plan ends done and files both tickets', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { claim } = await import('../src/claim.mjs');
  const { remoteDoor } = await import('../src/remote-door.mjs');
  const { db, mk } = setup();
  const server = createApi(db, { tracker: local({ db }), agent: { complete: async () => JSON.stringify({ same: false, why: 'A test read: two faults.' }) }, lanes, repos: { r: {} }, token: 'made-up', log: () => {} });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const home = mkdtempSync(join(tmpdir(), 'of-door-'));
  try {
    claim({ home, port: server.address().port, version: '1.0.0', token: 'made-up' });
    const c = mk({ filing: plan() });
    c.adapters = {}; // the run record's shape: the job's own adapters, with no door of its own
    c.adapters.door ??= remoteDoor({ home, wait: 1000, poll: 20 });
    assert.deepEqual(await filePlan(c), GO);
    assert.equal(heads(db).length, 1);
    assert.equal(c.out.status, 'done');
    assert.match(c.out.result, /Filed the plan:/);
    assert.equal(c.out.filingReceipt.length, 3);
  } finally { server.close(); rmSync(home, { recursive: true, force: true }); }
});

test('the job engine gives its adapters a door; with no engine serving the door fails after its wait', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { remoteDoor } = await import('../src/remote-door.mjs');
  const home = mkdtempSync(join(tmpdir(), 'of-door-'));
  try {
    await assert.rejects(remoteDoor({ home, wait: 50, poll: 10 })(plan()), /no engine serves here/);
  } finally { rmSync(home, { recursive: true, force: true }); }
  assert.match((await import('node:fs')).readFileSync(new URL('../src/engine.mjs', import.meta.url), 'utf8'), /built\.adapters\.door \?\?= remoteDoor\(\)/);
});

test('the titles of a dropped plan are stored as missing parts beside the parts the build named', async () => {
  const { db, mk } = setup();
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'The outcome', job: 'review', intent: 'open', body: '## Done when\n- It works' });
  db.upsertTicket({ id: 'T-1', source: 'test', parent: 'O-1', line: 1, body: 'Build it.\n\n## Done when\n- The page loads' });
  const a = await filePlan(mk({ filing: plan() }));
  db.addEntry({ ticket: 'T-1', kind: 'instruction', key: a.back.key, body: { text: a.back.text } });
  const c = Object.assign(mk({ filing: plan() }), { sid: 'build/make', undone: { parts: [{ part: 'the export', state: 'new', repo: 'r' }] } });
  assert.deepEqual(await filePlan(c), GO);
  assert.deepEqual(missingOf(db, 'T-1').missing.map(m => [m.part, m.repo]), [['the export', 'r'], ['Build the first part', 'r'], ['Build the second part', 'r']]);
});

test('the door refuses the build that calls it, and files for one whose ticket files, for a review and for a person', async () => {
  const { db } = setup();
  db.upsertTicket({ id: 'T-2', source: 'test', title: 'Build the page', body: '## Done when\n- The page loads', job: 'build', intent: 'open', repo: 'r' });
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'The outcome', job: 'review', intent: 'open', body: '## Done when\n- It works' });
  db.startRun({ id: 'r2', ticket: 'T-2', job: 'build' });
  db.startRun({ id: 'r3', ticket: 'O-1', job: 'review' });
  const server = createApi(db, { tracker: local({ db }), agent: { complete: async () => JSON.stringify({ same: false, why: 'A test read: two faults.' }) }, lanes, repos: { r: {} }, token: 'made-up', log: () => {}, caller: async req => (req.headers['x-of-run'] ? { run: req.headers['x-of-run'], by: 'header' } : null) });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const post = async (path, body, run) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer made-up', ...(run && { 'x-of-run': run }) }, body: JSON.stringify(body) }); return { code: r.status, error: (await r.json()).error }; };
  try {
    const n = db.tickets().length, no = await post('/api/filing', plan(), 'r2');
    assert.equal(no.code, 403);
    assert.match(no.error, /comes from the build of T-2, and a build files no tickets/);
    assert.equal((await post('/api/goals', { text: 'A new goal' }, 'r2')).code, 403);
    assert.equal((await post('/api/events', { type: 'ticket.upsert', key: 'k', payload: { id: 'N-1', title: 'New' } }, 'r2')).code, 403);
    assert.equal(db.tickets().length, n, 'nothing is filed');
    for (const [i, run] of ['r1', 'r3', 'a-run-of-another-engine', null].entries()) assert.equal((await post('/api/filing', plan({ key: `k${i}` }), run)).code, 200, String(run));
  } finally { server.close(); }
});
