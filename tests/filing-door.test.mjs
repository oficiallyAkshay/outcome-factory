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
import { readBrowser } from '../src/browser-field.mjs';

const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
const lanes = [{ id: 'of', key: 'repo', values: ['r'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1 }];
const plan = (o = {}) => ({
  key: 'door',
  outcome: { title: 'Parent: a session files with one command', goal: 'A session files a whole outcome in one step.',
    lines: [{ title: 'One command files', detail: 'The command files every ticket on its line.' }, 'Receipt is printed\nThe command prints each row as done or not done.'],
    reasons: [{ line: 1, reason: 'A test of the route shows it, and merged code is all it needs.' }, { line: 2, reason: 'A test of the command shows the receipt.' }] },
  tickets: [
    { key: 'route', title: 'Add the filing route', body: 'Add the route.', done: ['The route files a plan, with a test.'], repo: 'r', line: 1 },
    { key: 'cli', title: 'Print the receipt', body: 'Print it.', done: ['The command prints the receipt, with a test.'], repo: 'r', line: 2, blockers: ['route'] },
  ],
  fates: [],
  ...o,
});
const auth = { authorization: 'Bearer made-up', 'content-type': 'application/json' };

async function engine({ create = null, seed = () => {}, labels = null, extra = {}, browserApps = [] } = {}) {
  const db = open();
  seed(db);
  const board = local({ db });
  const tracker = { ...board, ...(create ? { create: t => create(t, board) } : {}), ...(labels ? { labels } : {}), ...extra };
  const srv = createApi(db, { tracker, lanes, repos: { r: {} }, browserApps, token: 'made-up', log: () => {} }).listen(0, '127.0.0.1');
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
      `done  outcome ${head.id}  team ${head.id.split('-')[0]}  Parent: a session files with one command`,
      `done  ticket ${route.id}  line 1  r  Add the filing route`,
      `done  ticket ${cli.id}  line 2  r  Print the receipt  (waits on ${route.id})`,
      'reason  line 1  One command files  filed with a reason, no proof: A test of the route shows it, and merged code is all it needs.',
      'reason  line 2  Receipt is printed  filed with a reason, no proof: A test of the command shows the receipt.',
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
    assert.deepEqual(r.faults.map(f => `${f.ticket} ${f.rule}`), ['plan:route repo-key', 'plan:cli blocker']);
    assert.ok(r.receipt.rows.every(x => !x.done));
    assert.equal(db.tickets().length, before, 'nothing is written');
    const fated = await send(plan({ fates: [{ outcome: 'O-9', fate: 'keep' }] }));
    assert.equal(fated.http, 200, JSON.stringify(fated.faults));
    assert.deepEqual(fated.receipt.rows.at(-1), { row: 'fate', outcome: 'O-9', fate: 'keep', done: true });
  } finally { srv.close(); }
});

test('an open outcome of the work stream the plan names no fate for is kept, and the receipt lists each kept by default', async () => {
  const other = id => ({ id, source: 't', title: `Parent: other work ${id}`, body: '## Done when\n\n- Other work done\n      It is done.\n', job: 'review', intent: 'open', labels: ['stream:of'], repo: 'r' });
  const { db, srv, send, base } = await engine({ seed: db => { db.upsertTicket(other('O-8')); db.upsertTicket(other('O-9')); } });
  try {
    const r = await send(plan({ key: 'kept', outcome: { ...plan().outcome, stream: 'of' }, fates: [{ outcome: 'O-8', fate: 'waits' }] }));
    assert.equal(r.http, 200, JSON.stringify(r.faults));
    assert.deepEqual(r.receipt.rows.filter(x => x.row === 'fate'), [
      { row: 'fate', outcome: 'O-8', fate: 'waits', done: true },
      { row: 'fate', outcome: 'O-9', fate: 'keep', done: true, defaulted: true },
    ]);
    const { receiptText } = await import('../src/filing-door.mjs');
    const text = receiptText(r);
    assert.match(text, /^done  fate O-8 waits$/m);
    assert.match(text, /^done  fate O-9 keep \(by default: the plan names no fate\)$/m);
    assert.deepEqual(db.ticket('O-9').blockers ?? [], [], 'a kept outcome gets no link');
    // The door writes a keep row for each into the outcome's text, so the filed outcome passes the filing check at once.
    assert.match(db.ticket(r.receipt.outcome).body, /\n## Other outcomes\n\n- O-8: keep\n- O-9: keep\n$/);
    const check = await (await fetch(`${base}/api/filing/check/${r.receipt.outcome}`, { headers: auth })).json();
    assert.deepEqual(check.faults.filter(f => /^fate/.test(f.rule)), [], 'each other open outcome has its fate');
  } finally { srv.close(); }
});

test('the refusal names a command that runs with no outcome-factory on the command path, and it files the plan', async () => {
  const { writeRefusal } = await import('../src/filing-hook.mjs');
  const { db, srv } = await engine();
  const home = mkdtempSync(join(tmpdir(), 'of-door-cmd-'));
  claim({ home, port: srv.address().port, version: 'test', token: 'made-up' });
  try {
    const why = writeRefusal('mcp__linear__save_issue', { title: 'Draw the wait wire' });
    const cmd = /run `([^`]*<plan file>)`/.exec(why)?.[1];
    assert.ok(cmd, why);
    const file = join(home, 'plan.json');
    writeFileSync(file, JSON.stringify(plan({ key: 'door-cmd' })));
    const { stdout } = await promisify(execFile)('/bin/sh', ['-c', cmd.replace('<plan file>', `'${file}'`)], { env: { PATH: '/usr/bin:/bin', OF_HOME: home } });
    const head = db.tickets().find(t => t.title === plan().outcome.title);
    assert.ok(head, 'the command from the refusal files the outcome');
    assert.match(stdout, new RegExp(`^done  outcome ${head.id} `));
  } finally { release({ home }); srv.close(); }
});

test('a repository label the team the plan files in lacks is named in the first answer with every other fault, before any write', async () => {
  const labels = async team => ({ team: team ?? 'A', labels: team === 'B' ? [] : ['repo:r'] });
  const { db, srv, send } = await engine({ extra: { labels },
    seed: db => db.upsertTicket({ id: 'B-1', source: 't', team: 'B', title: 'Parent: the bigger goal', body: '## Done when\n\n- Bigger goal met\n      It is met.\n', job: 'review', intent: 'open', repo: 'r' }) });
  try {
    const before = db.tickets().length;
    const bad = plan({ key: 'label', outcome: { ...plan().outcome, parent: 'B-1' }, tickets: [plan().tickets[0], { ...plan().tickets[1], blockers: ['nothing'] }] });
    const r = await send(bad);
    assert.equal(r.http, 422);
    assert.deepEqual(r.faults.map(f => `${f.ticket} ${f.rule}`).sort(), ['plan:cli blocker', 'plan:cli repo-label', 'plan:route repo-label']);
    assert.match(r.faults.find(f => f.rule === 'repo-label').text, /label repo:r is missing on team B/);
    assert.equal(db.tickets().length, before, 'nothing is written');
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

// A tracker with teams, as Linear files: a ticket goes in its parent's team, else in the team the door names, else the first team.
const teamed = (calls, first = 'A') => (t, board) => { calls.push({ parent: t.parent ?? null, teamFrom: t.teamFrom ?? null });
  return board.create({ ...t, teamFrom: t.parent ? null : t.teamFrom ?? first }); };
const head = (id, team) => ({ id, source: 't', team, title: `Parent: work ${id}`, body: '## Done when\n\n- Work done\n      It is done.\n', job: 'review', intent: 'open', labels: ['stream:of'], repo: 'r' });
const teamOfId = id => String(id).split('-')[0];

test('a new outcome and all its tickets are filed in the team that holds most of its work stream\'s outcomes; its labels are read there', async () => {
  const calls = [], asked = [];
  const { db, srv, send } = await engine({ create: teamed(calls), labels: async team => { asked.push(team); return { team: team ?? 'A', labels: ['repo:r'] }; },
    seed: db => { db.upsertTicket(head('A-1', 'A')); db.upsertTicket(head('B-1', 'B')); db.upsertTicket(head('B-2', 'B')); } });
  try {
    const r = await send(plan({ outcome: { ...plan().outcome, stream: 'of' } }));
    assert.equal(r.http, 200, JSON.stringify(r.faults));
    assert.deepEqual(asked, ['B'], 'the label check reads the labels of the team the plan files in');
    assert.equal(calls[0].teamFrom, 'B');
    const out = db.ticket(r.receipt.outcome);
    assert.equal(teamOfId(out.id), 'B');
    assert.deepEqual(db.children(out.id).map(k => teamOfId(k.parent)), ['B', 'B'], 'each ticket goes under the outcome, in its team');
    assert.equal(r.receipt.rows[0].team, 'B');
    const { receiptText } = await import('../src/filing-door.mjs');
    assert.match(receiptText(r), new RegExp(`^done  outcome ${out.id}  team B  Parent: a session files with one command$`, 'm'));
  } finally { srv.close(); }
});

test('a work stream with no outcome yet files in the first team of the settings', async () => {
  const calls = [], asked = [];
  const { db, srv, send } = await engine({ create: teamed(calls), labels: async team => { asked.push(team); return { team: team ?? 'A', labels: ['repo:r'] }; } });
  try {
    const r = await send(plan({ outcome: { ...plan().outcome, stream: 'of' } }));
    assert.equal(r.http, 200, JSON.stringify(r.faults));
    assert.deepEqual(asked, [undefined]);
    assert.equal(calls[0].teamFrom, null);
    assert.equal(teamOfId(r.receipt.outcome), 'A');
    assert.equal(r.receipt.rows[0].team, 'A');
    assert.ok(db.ticket(r.receipt.outcome));
  } finally { srv.close(); }
});

test('a plan with outcome.parent keeps the parent\'s team, whatever team holds most of the work stream', async () => {
  const calls = [], asked = [];
  const { db, srv, send } = await engine({ create: teamed(calls), labels: async team => { asked.push(team); return { team, labels: ['repo:r'] }; },
    seed: db => { db.upsertTicket(head('B-1', 'B')); db.upsertTicket(head('B-2', 'B')); db.upsertTicket({ ...head('C-1', 'C'), labels: [] }); } });
  try {
    const r = await send(plan({ outcome: { ...plan().outcome, parent: 'C-1' } }));
    assert.equal(r.http, 200, JSON.stringify(r.faults));
    assert.deepEqual(asked, ['C']);
    assert.equal(calls[0].parent, 'C-1');
    assert.equal(calls[0].teamFrom, null);
    assert.equal(db.ticket(r.receipt.outcome).parent, 'C-1');
  } finally { srv.close(); }
});

test('a plan whose outcome.parent is a build ticket is filed under that ticket\'s outcome, and the receipt says so', async () => {
  const calls = [];
  const { db, srv, send } = await engine({ create: teamed(calls), seed: db => { db.upsertTicket(head('B-1', 'B')); db.upsertTicket({ ...head('B-2', 'B'), job: 'build', parent: 'B-1', body: '', line: 1 }); } });
  try {
    const r = await send(plan({ outcome: { ...plan().outcome, parent: 'B-2' } }));
    assert.equal(r.http, 200, JSON.stringify(r.faults));
    assert.equal(db.ticket(r.receipt.outcome).parent, 'B-1', 'the outcome sits under the round, not under the build');
    assert.equal(calls[0].parent, 'B-1');
    assert.equal(db.children('B-2').length, 0, 'the build gains no sub-ticket');
    assert.deepEqual(r.notes.filter(n => n.rule === 'parent').map(n => n.text), ['the parent B-2 is a work ticket: the outcome is filed under its outcome B-1']);
  } finally { srv.close(); }
});

test('a plan ticket may take the role main-repair, so the engine reads it as the repair of a red main; another role is a fault', async () => {
  const { db, send, srv } = await engine();
  try {
  const bad = await send(plan({ key: 'badrole', tickets: [{ ...plan().tickets[0], role: 'owner-review' }, plan().tickets[1]] }));
  assert.equal(bad.status, 'refused');
  assert.match(JSON.stringify(bad.faults), /may take only the role main-repair/);
  const r = await send(plan({ key: 'repairrole', tickets: [{ ...plan().tickets[0], role: 'main-repair' }, plan().tickets[1]] }));
  assert.equal(r.status, 'filed');
  const t = db.tickets().find(x => x.title.includes('Add the filing route'));
  assert.ok(t.roles.includes('main-repair'));
  } finally { srv.close(); }
});

test('a line with neither a proof nor a reason is refused, naming the line and both fixes; a proof or a reason files it', async () => {
  const { db, srv, send } = await engine();
  try {
    const bare = plan({ key: 'bare', outcome: { ...plan().outcome, reasons: [{ line: 1, reason: 'A test of the route shows it.' }] } });
    const r = await send(bare);
    assert.equal(r.status, 'refused');
    const f = r.faults.find(x => x.rule === 'proof');
    assert.match(f.text, /line 2 \("Receipt is printed"\) has no proof and no reason/);
    assert.match(f.text, /outcome\.proofs/);
    assert.match(f.text, /outcome\.reasons/);
    assert.equal(db.tickets().length, 0, 'a refused plan writes nothing');
    const empty = await send(plan({ key: 'empty', outcome: { ...plan().outcome, reasons: [{ line: 1, reason: ' ' }, { line: 2, reason: 'ok' }] } }));
    assert.match(empty.faults.find(x => x.rule === 'proof').text, /line 1 has an empty reason/);
    const ok = await send(plan({ key: 'ok' }));
    assert.equal(ok.status, 'filed');
    assert.deepEqual(ok.receipt.reasons.map(x => x.line), [1, 2], 'the receipt lists each line filed with a reason');
  } finally { srv.close(); }
});

test('a plan with Rulings and Looked up files both after the Done when list, word for word, and the lines keep their keys', async () => {
  const { db, srv, send } = await engine();
  try {
    const sections = [{ title: 'Rulings', text: 'The owner chose the short form.\n- Keep the old name.' }, { title: 'Looked up', text: 'The route answers 422 on a fault.' }];
    const r = await send(plan({ outcome: { ...plan().outcome, sections } }));
    assert.equal(r.http, 200);
    const head = db.tickets().find(t => t.title === 'Parent: a session files with one command');
    const body = head.body;
    for (const s of sections) assert.ok(body.includes(`## ${s.title}\n\n${s.text}\n`), `${s.title} is read back word for word`);
    assert.ok(body.indexOf('## Done when') < body.indexOf('## Rulings') && body.indexOf('## Rulings') < body.indexOf('## Looked up'));
    assert.equal(db.lines(head.id).length, 2, 'both lines are kept');
    assert.ok(db.lines(head.id).every(l => l.key), 'each line keeps its key');
    assert.equal(db.children(head.id).length, 2);
  } finally { srv.close(); }
});

test('a plan with an unknown field is refused, the fault names the field, and nothing is written', async () => {
  const { db, srv, send } = await engine();
  try {
    const before = db.tickets().length;
    const r = await send(plan({ outcome: { ...plan().outcome, rulings: 'lost' } }));
    assert.equal(r.http, 422);
    assert.ok(r.faults.some(f => f.text.includes('outcome.rulings')), 'the fault names the field');
    const t = await send(plan({ tickets: [{ ...plan().tickets[0], notes: 'x' }, plan().tickets[1]] }));
    assert.ok(t.faults.some(f => f.text.includes('tickets[0].notes')));
    const s = await send(plan({ outcome: { ...plan().outcome, sections: [{ title: 'Done when', text: 'x' }] } }));
    assert.equal(s.http, 422);
    assert.equal(db.tickets().length, before, 'nothing is written');
  } finally { srv.close(); }
});

const schedule = (extra = {}) => ({ measure: 'a round of the audit is filed each week', target: { comparison: '>=', number: 1, unit: 'count' }, window: { count: 7, unit: 'days', reason: 'one round each week' },
  trigger: { type: 'clock', every: 7, unit: 'days' }, source: { type: 'metric', provider: 'posthog', name: 'weekly rounds', select: 'field:count' }, readOn: 'anywhere', watchOnly: true, ...extra });
const scheduled = (o = {}, p = schedule()) => ({ key: 'sched', outcome: { title: 'Parent: the weekly audit runs', goal: 'The audit runs each week and files its own rounds.', lines: ['A round is filed\nOne round is filed each week.'],
  proofs: [{ line: 1, proof: p }] }, tickets: [], fates: [], ...o });

test('an outcome with a schedule and no ticket files, and it waits on the outcome its plan names before anything can start', async () => {
  const other = { id: 'O-5', source: 't', title: 'Parent: first work', body: '## Done when\n\n- Work done\n      It is done.\n', job: 'review', intent: 'open', labels: ['stream:of'], repo: 'r' };
  const { db, srv, send } = await engine({ seed: db => db.upsertTicket(other) });
  try {
    const r = await send(scheduled({ outcome: { ...scheduled().outcome, stream: 'of' }, fates: [{ outcome: 'O-5', fate: 'blocks' }] }));
    assert.equal(r.http, 200, JSON.stringify(r.faults));
    const head = db.tickets().find(t => t.title === 'Parent: the weekly audit runs');
    assert.ok(head, 'the outcome is filed');
    assert.deepEqual(head.blockers, ['O-5'], 'the wait is set in the write that made it');
    assert.equal(db.children(head.id).length, 0);
  } finally { srv.close(); }
});

test('the same plan with no schedule and no ticket is refused, and nothing is written', async () => {
  const { db, srv, send } = await engine();
  try {
    const before = db.tickets().length;
    const p = scheduled();
    const r = await send({ ...p, outcome: { ...p.outcome, proofs: undefined, reasons: [{ line: 1, reason: 'A test shows it files each week.' }] } });
    assert.equal(r.http, 422);
    assert.ok(r.faults.some(f => f.text.includes('the plan has no ticket')));
    const w = await send(scheduled({}, schedule({ watchOnly: undefined })));
    assert.equal(w.http, 422, 'a proof that is not watch-only is no schedule');
    assert.equal(db.tickets().length, before);
  } finally { srv.close(); }
});

test('a plan ticket takes a browser object: the door writes the block, and an unknown app or a change with no method is refused with the known names', async () => {
  const { db, srv, send } = await engine({ browserApps: ['shop'] });
  const withBrowser = (key, browser) => plan({ key, tickets: [{ ...plan().tickets[0], browser }, plan().tickets[1]] });
  try {
    const bad = await send(withBrowser('b1', { apps: ['moon'] }));
    assert.equal(bad.status, 'refused');
    assert.match(bad.faults.find(x => x.rule === 'browser').text, /moon.*Known names: repo, shop/);
    const noMethod = await send(withBrowser('b2', { apps: ['shop'], changes: [{ app: 'shop', path: '/x' }] }));
    assert.match(noMethod.faults.find(x => x.rule === 'browser').text, /method/);
    assert.equal(db.tickets().length, 0, 'a refused plan writes nothing');
    const ok = await send(withBrowser('b3', { apps: ['repo', 'shop'], changes: [{ app: 'shop', method: 'POST', path: '/x', times: 2 }] }));
    assert.equal(ok.status, 'filed');
    const filed = db.ticket(ok.receipt.rows.find(r => r.row === 'ticket').id);
    assert.deepEqual(readBrowser(filed.body).value.apps, ['repo', 'shop']);
    assert.match(filed.body, /Add the route\./, 'the ticket keeps its words');
  } finally { srv.close(); }
});

test('a plan whose outcome has the title of an open outcome under the same parent is refused as a twin; the same plan again, a new title and another parent pass', async () => {
  const { db, srv, send } = await engine({ seed: db => { db.upsertTicket(head('R-1', 'R')); } });
  try {
    const first = await send(plan({ key: 'round-one', outcome: { ...plan().outcome, title: 'Parent: Pool Fixes: Design (Dec 27)', parent: 'R-1' } }));
    assert.equal(first.http, 200, JSON.stringify(first.faults));
    const again = await send(plan({ key: 'round-one-second', outcome: { ...plan().outcome, title: 'Parent: Pool Fixes: Design (Dec 27)', parent: 'R-1' } }));
    assert.equal(again.http, 422);
    assert.deepEqual(again.faults.map(f => f.rule), ['repeat', 'repeat', 'twin']);
    const twinFault = again.faults.find(f => f.rule === 'twin');
    assert.match(twinFault.text, new RegExp(`${first.receipt.outcome} under R-1 already holds the title`));
    assert.doesNotMatch(twinFault.text, /part 2/, 'a plan that repeats its lines is not offered a part title');
    assert.equal(db.children('R-1').length, 1, 'nothing is written');
    // The refusal names a title that passes, so an agent whose plan has lines of its own is not sent to `into`, which refuses them.
    const newLines = { ...plan().outcome, lines: ['A line nobody filed\nIt is new.'], reasons: [{ line: 1, reason: 'A test shows it, and merged code settles it.' }], title: 'Parent: Pool Fixes: Design (Dec 27)', parent: 'R-1' };
    const fresh = await send(plan({ key: 'round-one-fresh', outcome: newLines, tickets: [{ ...plan().tickets[0], line: 1 }] }));
    assert.equal(fresh.http, 422);
    const free = /change only the outcome's title, to "([^"]+)"/.exec(fresh.faults[0].text)[1];
    assert.equal(free, 'Parent: Pool Fixes: Design (Dec 27), part 2');
    const lined = await send({ key: 'lined', into: first.receipt.outcome, outcome: plan().outcome, tickets: plan().tickets });
    assert.equal(lined.http, 422);
    assert.match(lined.faults.map(f => f.text).join('\n'), /is a new outcome: send `outcome`.*no `into`/);
    const part = await send(plan({ key: 'round-one-part', outcome: { ...newLines, title: free }, tickets: [{ ...plan().tickets[0], line: 1 }] }));
    assert.equal(part.http, 200, JSON.stringify(part.faults));
    const same = await send(plan({ key: 'round-one', outcome: { ...plan().outcome, title: 'Parent: Pool Fixes: Design (Dec 27)', parent: 'R-1' } }));
    assert.equal(same.http, 200, 'the same plan sent again is no twin of its own outcome');
    const named = await send(plan({ key: 'round-one-other', outcome: { ...newLines, lines: ['Another new line\nIt is new too.'], title: 'Parent: Pool Fixes: Design, the rest (Dec 27)' }, tickets: [{ ...plan().tickets[0], line: 1 }] }));
    assert.equal(named.http, 200, JSON.stringify(named.faults));
    const other = await send(plan({ key: 'elsewhere', outcome: { ...plan().outcome, title: 'Parent: Pool Fixes: Design (Dec 27)' } }));
    assert.equal(other.http, 200, 'the same title under no parent is no twin');
  } finally { srv.close(); }
});

test('a plan whose line repeats an open line of an open outcome of the same round is refused with that outcome and line; a new line passes', async () => {
  const { db, srv, send } = await engine({ seed: db => { db.upsertTicket(head('R-1', 'R')); } });
  try {
    const first = await send(plan({ key: 'a-one', outcome: { ...plan().outcome, title: 'Parent: Footfall fixes, run one', parent: 'R-1' } }));
    assert.equal(first.http, 200, JSON.stringify(first.faults));
    const other = { ...plan().outcome, title: 'Parent: Footfall fixes, run two', parent: 'R-1', lines: ['one command files\nThe same cause, put in other words.', 'A line of its own\nIt is new.'],
      reasons: [{ line: 1, reason: 'A test shows it, and merged code settles it.' }, { line: 2, reason: 'A test shows it, and merged code settles it.' }] };
    const again = await send(plan({ key: 'a-two', outcome: other, tickets: [{ ...plan().tickets[0], line: 1 }, { ...plan().tickets[1], line: 2 }] }));
    assert.equal(again.http, 422);
    const rep = again.faults.filter(f => f.rule === 'repeat');
    assert.equal(rep.length, 1);
    assert.match(rep[0].text, new RegExp(`line 1 repeats line 1 .* of ${first.receipt.outcome}.*"into": "${first.receipt.outcome}"`));
    const fresh = await send(plan({ key: 'a-three', outcome: { ...other, lines: ['A third line\nIt is new.'], reasons: [{ line: 1, reason: 'A test shows it, and merged code settles it.' }] }, tickets: [{ ...plan().tickets[0], line: 1 }] }));
    assert.equal(fresh.http, 200, JSON.stringify(fresh.faults));
  } finally { srv.close(); }
});

test('a plan that points at a tracker attachment is refused with the branch way named, and nothing is written', async () => {
  const { db, srv, send } = await engine();
  try {
    const before = db.tickets().length;
    const link = 'https://uploads.linear.app/aaaa/bbbb/design.zip';
    const bad = plan({ tickets: [{ ...plan().tickets[0], body: `Build the page from [the design](${link}).` }, plan().tickets[1]] });
    const r = await send(bad);
    assert.equal(r.http, 422);
    assert.deepEqual(r.faults.map(f => `${f.ticket} ${f.rule}`), ['plan:route attachment']);
    assert.match(r.faults[0].text, /branch of a private repository/);
    assert.equal(db.tickets().length, before, 'nothing is written');
    assert.equal((await send(plan())).http, 200, 'the same plan with the design on a branch files');
  } finally { srv.close(); }
});

test('the free title keeps the line key at its end and skips a part that is taken', async () => {
  const { freeTitle } = await import('../src/filing-door.mjs');
  const key = 'Parent: Pool Fixes: Design (Dec 27) [design-fixed]';
  assert.equal(freeTitle(key, () => false), 'Parent: Pool Fixes: Design (Dec 27), part 2 [design-fixed]');
  assert.equal(freeTitle(key, t => t.includes('part 2')), 'Parent: Pool Fixes: Design (Dec 27), part 3 [design-fixed]');
});
