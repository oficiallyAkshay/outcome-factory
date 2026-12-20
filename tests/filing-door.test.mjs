// The one ticket door (src/filing-door.mjs): POST /api/filing and `outcome-factory file <plan file>` file a whole outcome from one
// plan, check it before any write, file it once, finish a plan a tracker error stopped, and print a receipt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { claim, release } from '../src/claim.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileChild } from '../src/child.mjs';

const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
const lanes = [{ id: 'of', key: 'repo', values: ['r'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1 }];
const plan = (o = {}) => ({
  key: 'door',
  outcome: { title: 'Parent: a session files with one command', goal: 'A session files a whole outcome in one step.',
    lines: [{ title: 'One command files', detail: 'The command files every ticket on its line.' }, 'Receipt is printed\nThe command prints each row as done or not done.'] },
  tickets: [
    { key: 'route', title: 'Add the filing route', body: 'Add the route.', done: ['The route files a plan, with a test.'], repo: 'r', line: 1 },
    { key: 'cli', title: 'Print the receipt', body: 'Print it.', done: ['The command prints the receipt, with a test.'], repo: 'r', line: 2, blockers: ['route'] },
  ],
  fates: [],
  ...o,
});
const auth = { authorization: 'Bearer made-up', 'content-type': 'application/json' };

async function engine({ create = null, seed = () => {}, labels = null } = {}) {
  const db = open();
  seed(db);
  const board = local({ db });
  const tracker = { ...board, ...(create ? { create: t => create(t, board) } : {}), ...(labels ? { labels } : {}) };
  const srv = createApi(db, { tracker, lanes, repos: { r: {} }, token: 'made-up', log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const send = async p => { const r = await fetch(`${base}/api/filing`, { method: 'POST', headers: auth, body: JSON.stringify(p) }); return { ...(await r.json()), http: r.status }; };
  return { db, srv, base, send };
}

test('outcome-factory file files an outcome with every ticket on its line and prints the receipt; the same plan files once', async () => {
  const { db, srv } = await engine();
  const home = mkdtempSync(join(tmpdir(), 'of-file-'));
  claim({ home, port: srv.address().port, version: 'test', token: 'made-up' });
  try {
    const file = join(home, 'plan.json');
    writeFileSync(file, JSON.stringify(plan()));
    const run = () => promisify(execFile)(process.execPath, ['--no-warnings', bin, 'file', file], { env: { ...process.env, OF_HOME: home } });
    const { stdout } = await run();
    const head = db.tickets().find(t => t.title === 'Parent: a session files with one command');
    assert.ok(head, 'the outcome is filed');
    const kids = db.children(head.id);
    assert.deepEqual(kids.map(k => [k.line, k.repo]).sort(), [[1, 'r'], [2, 'r']]);
    const route = kids.find(k => k.line === 1), cli = kids.find(k => k.line === 2);
    assert.deepEqual(cli.blockers, [route.id]);
    assert.equal(stdout.trim(), [
      `done  outcome ${head.id}  Parent: a session files with one command`,
      `done  ticket ${route.id}  line 1  r  Add the filing route`,
      `done  ticket ${cli.id}  line 2  r  Print the receipt  (waits on ${route.id})`,
      `first ticket ${route.id} waits on nothing`,
    ].join('\n'));
    const count = db.tickets().length;
    assert.equal((await run()).stdout.trim(), stdout.trim(), 'the second run prints the same receipt');
    assert.equal(db.tickets().length, count, 'the same plan files once');
  } finally { release({ home }); srv.close(); }
});

test('a plan that fails the check writes nothing and returns each fault', async () => {
  const { db, srv, send } = await engine({ seed: db => db.upsertTicket({ id: 'O-9', source: 't', title: 'Parent: other work', body: '## Done when\n\n- Other work done\n      It is done.\n', job: 'review', intent: 'open', labels: ['stream:of'], repo: 'r' }) });
  try {
    const before = db.tickets().length;
    const bad = plan({ outcome: { ...plan().outcome, stream: 'of' }, tickets: [{ ...plan().tickets[0], repo: 'x' }, { ...plan().tickets[1], blockers: ['nothing'] }] });
    const r = await send(bad);
    assert.equal(r.http, 422);
    assert.equal(r.ok, false);
    assert.deepEqual(r.faults.map(f => `${f.ticket} ${f.rule}`), ['plan:route repo-key', 'plan:cli blocker', 'plan:outcome fate']);
    assert.ok(r.receipt.rows.every(x => !x.done));
    assert.equal(db.tickets().length, before, 'nothing is written');
    const fated = await send(plan({ fates: [{ outcome: 'O-9', fate: 'keep' }] }));
    assert.equal(fated.http, 200, JSON.stringify(fated.faults));
    assert.deepEqual(fated.receipt.rows.at(-1), { row: 'fate', outcome: 'O-9', fate: 'keep', done: true });
  } finally { srv.close(); }
});

test('a tracker error part way is finished by the next run of the same plan, with no copy', async () => {
  let fail = 1;
  const { db, srv, send } = await engine({ create: (t, board) => { if (t.line === 2 && fail-- > 0) throw new Error('tracker down'); return board.create(t); } });
  try {
    const first = await send(plan());
    assert.equal(first.http, 502);
    assert.equal(first.status, "partial");
    assert.deepEqual(first.receipt.rows.map(x => x.done), [true, true, false]);
    assert.match(first.receipt.error, /tracker down/);
    const second = await send(plan());
    assert.equal(second.http, 200);
    assert.deepEqual(second.receipt.rows.map(x => x.done), [true, true, true]);
    assert.equal(second.receipt.outcome, first.receipt.outcome);
    assert.equal(second.receipt.rows[1].id, first.receipt.rows[1].id);
    assert.equal(db.tickets().length, 3, 'one outcome and two tickets, no copy');
  } finally { srv.close(); }
});

test('fileChild refuses a ticket on a line its outcome lacks, or in a repository with no key', async () => {
  const db = open();
  db.upsertTicket({ id: 'G', source: 'local', title: 'Parent: g', body: '## Done when\n\n- One line here\n      It holds.\n', job: 'review', repo: 'r' });
  const adapters = { tracker: local({ db }), repos: ['r'] };
  await assert.rejects(fileChild(db, adapters, 'G', { key: 'a', title: 'Far line', body: 'x', line: 2 }), /serves line 2, the outcome has 1 line/);
  await assert.rejects(fileChild(db, adapters, 'G', { key: 'b', title: 'Other repo', body: 'x', repo: 'x', line: 1 }), /repository x has no key/);
  assert.equal(db.children('G').length, 0);
  assert.ok(await fileChild(db, adapters, 'G', { key: 'c', title: 'Make this true: two', body: 'x', line: 2 }), "the engine's own line ticket is not a line's work");
  assert.ok(await fileChild(db, adapters, 'G', { key: 'd', title: 'Fine', body: 'x', repo: 'r', line: 1 }));
});

test('the receipt text names each fault, note, fate and a stop', async () => {
  const { receiptText } = await import('../src/filing-door.mjs');
  const r = { key: 'k', outcome: null, ok: false, error: 'tracker down', first: { key: 'a', id: null, waitsOn: ['O-2'] },
    rows: [{ row: 'outcome', title: 'Parent: x', id: null, done: false }, { row: 'fate', outcome: 'O-2', fate: 'blocks', done: false }] };
  assert.equal(receiptText({ faults: [{ ticket: 'plan:a', text: 'has no title' }], notes: [{ ticket: 'plan:outcome', text: 'work stream of is off' }], receipt: r }), [
    'fault plan:a: has no title', 'note plan:outcome: work stream of is off', 'not done  outcome -  Parent: x', 'not done  fate O-2 blocks',
    'first ticket a waits on O-2', 'stopped: tracker down. Send the same plan again to finish it.'].join('\n'));
});

test('a closed work ticket with an open child needs no fate and the plan passes; a fate for it is refused; the receipt notes the open child', async () => {
  const head = { source: 't', body: '## Done when\n\n- Other work done\n      It is done.\n', intent: 'open', labels: ['stream:of'], repo: 'r' };
  const { srv, send } = await engine({ seed: db => {
    db.upsertTicket({ ...head, id: 'O-1', title: 'Parent: other work', job: 'review' });
    db.upsertTicket({ ...head, id: 'W-1', title: 'Closed work', body: '', job: 'build', parent: 'O-1', outcome: 'O-1', intent: 'closed' });
    db.upsertTicket({ ...head, id: 'C-1', title: 'Open child', body: '', job: 'build', parent: 'W-1', outcome: 'W-1' }); // as the tracker reads it: a child's outcome is its parent
  } });
  try {
    const fated = await send(plan({ outcome: { ...plan().outcome, stream: 'of' }, fates: [{ outcome: 'O-1', fate: 'keep' }, { outcome: 'W-1', fate: 'keep' }] }));
    assert.equal(fated.http, 422);
    assert.deepEqual(fated.faults.map(f => f.text), ['W-1 is no open outcome']);
    const r = await send(plan({ outcome: { ...plan().outcome, stream: 'of' }, fates: [{ outcome: 'O-1', fate: 'keep' }] }));
    assert.equal(r.http, 200, JSON.stringify(r.faults));
    assert.ok(r.receipt.ok);
    assert.deepEqual(r.notes.filter(n => n.rule === 'fate'), [{ ticket: 'C-1', rule: 'fate', text: 'C-1 is open under W-1, which is closed: it needs no fate, read it' }]);
    const { receiptText } = await import('../src/filing-door.mjs');
    assert.match(receiptText(r), /^note C-1: C-1 is open under W-1, which is closed: it needs no fate, read it$/m);
  } finally { srv.close(); }
});

test('a plan into an outcome reads the tracker labels of that outcome\'s team, not the default team', async () => {
  const asked = [];
  const { srv, send } = await engine({
    labels: async team => { asked.push(team); return { team, labels: team === 'OSS' ? ['repo:r'] : [] }; },
    seed: db => db.upsertTicket({ id: 'O-5', source: 't', title: 'Parent: nits', body: '## Done when\n\n- A line\n      It is done.\n', job: 'review', intent: 'open', labels: ['stream:of'], repo: 'r', team: 'OSS' }),
  });
  try {
    const r = await send({ key: 'into-team', into: 'O-5', tickets: [{ key: 'a', title: 'A nit [a-line]', body: 'Fix it.', done: ['It is fixed, with a test.'], repo: 'r', line: 1 }] });
    assert.deepEqual(asked, ['OSS']);
    assert.ok(!r.faults.some(f => /label/.test(f.text)), JSON.stringify(r.faults));
  } finally { srv.close(); }
});
