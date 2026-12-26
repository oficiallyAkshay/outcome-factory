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
import { checkFiling, filesTickets, looseFaults, fatesOf, FATES } from '../src/filing-check.mjs';

const script = fileURLToPath(new URL('../scripts/check-filing.mjs', import.meta.url));
const body = '## Done when\n\n- Waits are visible\n      A held ticket shows what it waits on.\n- Questions are named\n      A ticket waiting on you shows its question.\n';
const kidBody = 'Change.\n\n## Done when\n\n- It shows, with a test.\n';
const head = { id: 'O-1', title: 'Parent: you see why', body };
const kid = (id, line, o = {}) => ({ id, title: `Do ${id}`, body: kidBody, intent: 'open', labels: ['repo:r'], line, ...o });
const LIVE = { id: 'of', mode: 'live' };
const ctx = (o = {}) => ({ streamOf: () => LIVE, repos: ['r'], labels: ['repo:r'], team: 'OSS', ...o });
const rules = r => r.faults.map(f => `${f.ticket} ${f.rule}`);

test('a fully filed outcome passes', () => {
  assert.deepEqual(checkFiling(head, [kid('A', 1), kid('B', 2)], ctx()), { outcome: 'O-1', ok: true, faults: [], notes: [], lines: [{ line: 1, reason: null }, { line: 2, reason: null }] });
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
  assert.deepEqual(r.notes, [{ ticket: 'O-1', rule: 'stream-off', stream: 'of', text: 'work stream of is off: nothing in it starts until it is live again' }]);
});

// Each line carries the real reason nothing of it runs, so the app never falls back to "Review not reached".
const reasons = r => r.lines.map(l => (l.reason ? `${l.line} ${l.reason.code}${l.reason.stream ? ` ${l.reason.stream}` : ''}` : `${l.line} -`));

test('a line with no session ticket carries not-filed, and the outcome says Not fully filed with the lines at fault', () => {
  const r = checkFiling(head, [kid('A', 1)], ctx());
  assert.deepEqual(reasons(r), ['1 -', '2 not-filed']);
  assert.equal(r.text, 'Not fully filed');
  assert.deepEqual(r.atFault, [2]);
  assert.deepEqual(checkFiling(head, [kid('A', 1, { labels: [] }), kid('B', 2)], ctx()).atFault, [1]);
});

test('every line of an outcome in a work stream that is off carries stream-off with its id', () => {
  const r = checkFiling(head, [kid('A', 1), kid('B', 2)], ctx({ streamOf: () => ({ id: 'of', mode: 'off' }) }));
  assert.deepEqual(reasons(r), ['1 stream-off of', '2 stream-off of']);
  assert.equal(r.text, undefined);
  const kidsOff = checkFiling(head, [kid('A', 1), kid('B', 2)], ctx({ streamOf: t => (t.id === 'B' ? { id: 'side', mode: 'off' } : LIVE) }));
  assert.deepEqual(reasons(kidsOff), ['1 -', '2 stream-off side']);
});

// Every other open outcome in the work stream gets a fate in the filing: keep, fold in, replace or cancel. The check refuses silence.
const fated = rows => ({ ...head, body: `${body}\n## Other outcomes\n\n${rows.map(r => `- ${r}`).join('\n')}\n` });
const beside = [{ id: 'O-2', title: 'Parent: runs are cheap' }, { id: 'O-3', title: 'Parent: waits are short' }];

test('an open outcome in the work stream with no fate is refused, and the fault names it', () => {
  const r = checkFiling(fated(['O-2: keep']), [kid('A', 1), kid('B', 2)], ctx({ beside }));
  assert.deepEqual(rules(r), ['O-1 fate']);
  assert.match(r.faults[0].text, /^O-3 "Parent: waits are short" is open in this work stream and has no fate/);
  assert.deepEqual(rules(checkFiling(fated(['O-2: keep', 'O-3: keep']), [kid('A', 1), kid('B', 2)], ctx({ beside }))), []);
});

test('one row gives one fate to every other open outcome, and a row with no fate is a fault', () => {
  assert.deepEqual(rules(checkFiling(fated(['every other: keep']), [kid('A', 1), kid('B', 2)], ctx({ beside }))), []);
  const r = checkFiling(fated(['O-2: keep', 'O-3: merge it']), [kid('A', 1), kid('B', 2)], ctx({ beside }));
  assert.deepEqual(r.faults.map(f => f.text), ['O-3: no fate (one of keep, fold in, replace, cancel)']);
});

test('a fate row whose id is a Markdown link reads the same as a bare id, for each fate', () => {
  const link = id => `[${id}](https://tracker.example/team/issue/${id}/parent-step-2-of-a-plan)`;
  for (const fate of FATES) {
    const tail = fate === 'fold in' ? ` ${link('T-3')}, T-4` : '';
    assert.deepEqual(fatesOf(fated([`${link('O-2')}: ${fate}${tail}`]).body), fatesOf(fated([`O-2: ${fate}${tail && ' T-3, T-4'}`]).body), fate);
    assert.equal(fatesOf(fated([`${link('O-2')}: ${fate}`]).body).get('O-2')?.fate, fate);
  }
  assert.deepEqual(fatesOf(fated([`${link('O-2')}: fold in ${link('T-3')}`]).body).get('O-2').tickets, ['T-3'], 'an id in the address is no ticket');
  // Six outcomes each had a keep row as a link, and the check said each had no fate.
  const six = [2, 3, 4, 5, 6, 7].map(n => ({ id: `O-${n}`, title: `Parent: other work ${n}` }));
  assert.deepEqual(rules(checkFiling(fated(six.map(o => `${link(o.id)}: keep`)), [kid('A', 1), kid('B', 2)], ctx({ beside: six }))), []);
  assert.deepEqual(rules(checkFiling(fated([`${link('O-2')} : keep`, `${link('O-3')}: merge it`]), [kid('A', 1), kid('B', 2)], ctx({ beside }))), ['O-1 fate']);
});

test('a fold-in whose tickets are not under the new outcome on a line is refused', () => {
  const childrenOf = id => (id === 'O-3' ? [kid('T-3', 1, { intent: 'closed' }), kid('X', 1, { intent: 'cancelled' })] : []);
  const r = checkFiling(fated(['O-2: keep', 'O-3: fold in']), [kid('A', 1), kid('B', 2)], ctx({ beside, childrenOf }));
  assert.deepEqual(r.faults.map(f => f.text), ['T-3, folded in from O-3, is not under this outcome on a line']);
  // Moved under the new outcome on a line, done or open, the fold-in passes; a fold-in row that names a ticket checks it too.
  assert.deepEqual(rules(checkFiling(fated(['O-2: keep', 'O-3: fold in T-3']), [kid('A', 1), kid('B', 2), kid('T-3', 2, { intent: 'closed' })], ctx({ beside }))), []);
  assert.deepEqual(rules(checkFiling(fated(['O-2: keep', 'O-3: fold in T-3']), [kid('A', 1), kid('B', 2), kid('T-3', undefined, { intent: 'closed' })], ctx({ beside }))), ['O-1 fold-in']);
  // "every other: fold in" folds the tickets of each open outcome it covers.
  assert.deepEqual(rules(checkFiling(fated(['every other: fold in']), [kid('A', 1), kid('B', 2)], ctx({ beside, childrenOf }))), ['O-1 fold-in']);
});

test('a replaced or cancelled outcome is closed by the filing: still open, it is a fault', () => {
  const r = checkFiling(fated(['O-2: replace', 'O-3: cancel']), [kid('A', 1), kid('B', 2)], ctx({ beside }));
  assert.deepEqual(r.faults.map(f => f.text), ['O-2 is to be replaced by this filing but is still open: close it', 'O-3 is to be cancelled by this filing but is still open: close it']);
  assert.deepEqual(rules(checkFiling(fated(['O-2: replace', 'O-3: cancel']), [kid('A', 1), kid('B', 2)], ctx({ beside: [] }))), []);
});

// The filing of 2026-12-20, with no private names: a new outcome with no tickets, an open outcome beside it with no fate, and two
// done tickets named as folded in from an earlier outcome but left under it.
test('the filing of 2026-12-20 is refused with each of its three faults named', () => {
  const filing = fated(['O-0: fold in D-1, D-2']);
  const childrenOf = id => (id === 'O-0' ? [kid('D-1', 1, { intent: 'closed' }), kid('D-2', 2, { intent: 'closed' })] : []);
  const r = checkFiling(filing, [], ctx({ beside: [{ id: 'O-2', title: 'Parent: runs are cheap' }], childrenOf }));
  assert.equal(r.ok, false);
  assert.deepEqual(r.faults.map(f => [f.rule, f.text]), [
    ['line-ticket', 'line 1 "Waits are visible" has no session ticket'],
    ['line-ticket', 'line 2 "Questions are named" has no session ticket'],
    ['fold-in', 'D-1, folded in from O-0, is not under this outcome on a line'],
    ['fold-in', 'D-2, folded in from O-0, is not under this outcome on a line'],
    ['fate', 'O-2 "Parent: runs are cheap" is open in this work stream and has no fate: keep, fold in, replace or cancel'],
  ]);
});

// The route on a real database and board, and the script against that same route: the same faults for the same outcome.
async function engine({ mode = 'live', down = false } = {}) {
  const db = open();
  // O-2 was open when O-1 was filed: only such an outcome needs a fate (an outcome filed later never fails an earlier one).
  // The times are given: two writes in one millisecond are a tie, and the fast macOS runner hit it.
  db.upsertTicket({ id: 'O-2', source: 't', title: 'Parent: runs are cheap', body, job: 'review', intent: 'open', labels: ['stream:of'], created: 1 });
  db.upsertTicket({ id: 'O-1', source: 't', title: head.title, body, job: 'review', intent: 'open', labels: ['stream:of'], created: 2 });
  db.upsertTicket({ id: 'A', source: 't', parent: 'O-1', outcome: 'O-1', title: 'Do A', body: kidBody, job: 'build', intent: 'open', repo: 'r', labels: ['repo:r', 'repo:s'], line: 1 });
  db.upsertTicket({ id: 'B', source: 't', parent: 'O-1', outcome: 'O-1', title: 'Make this true: Questions are named', body: kidBody, job: 'build', intent: 'open', repo: 'r', labels: ['repo:r'], line: 2 });
  db.upsertTicket({ id: 'L', source: 't', title: 'Loose work', body: kidBody, job: 'build', intent: 'open', labels: [] });
  db.upsertTicket({ id: 'O-9', source: 't', title: 'Parent: a closed one', body, job: 'review', intent: 'closed', labels: ['stream:of'] });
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
    assert.deepEqual(rules(r), ['O-1 line-ticket', 'A repository', 'O-1 fate']);
    assert.match(r.faults[2].text, /^O-2 /);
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

test('GET /api/tickets/:id sends each line its reason and the outcome its filing fault', async () => {
  const get = async (base, id) => (await fetch(`${base}/api/tickets/${id}`, { headers: { authorization: 'Bearer made-up' } })).json();
  let { srv, base } = await engine();
  try {
    const t = await get(base, 'O-1');
    assert.deepEqual(t.lines.map(l => [l.line, l.reason?.code ?? null]), [[1, null], [2, 'not-filed']]);
    assert.deepEqual(t.filing, { text: 'Not fully filed', lines: [1, 2] });
    assert.equal((await get(base, 'A')).filing, undefined);
  } finally { srv.close(); }
  ({ srv, base } = await engine({ mode: 'off' }));
  try {
    assert.deepEqual((await get(base, 'O-1')).lines.map(l => l.reason?.code === 'stream-off' ? l.reason.stream : l.reason?.code), ['of', 'not-filed']);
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

test('two outcomes whose waits form a loop: the check names the loop once', () => {
  // O-1 waits on O-2 through an outcome link, and B under O-2 waits on A under O-1: neither can ever start.
  const a = kid('A', 1, { parent: 'O-1' }), b2 = kid('B', 2, { parent: 'O-2' });
  const outcome = { ...head, blockers: ['O-2'] };
  const board = [outcome, a, kid('Z', 2, { parent: 'O-1' }), { id: 'O-2', title: 'Parent: other', parent: null, blockers: [] }, { ...b2, blockers: ['A'] }];
  const r = checkFiling(outcome, [a, kid('Z', 2, { parent: 'O-1' })], ctx({ board }));
  assert.equal(r.ok, false);
  assert.deepEqual(r.faults.map(f => [f.ticket, f.rule, f.text]), [['O-1', 'ring', 'waits on O-2, and O-1 and O-2 wait on each other: none of them can ever start until one link is taken off']]);
  // With the loop broken, the same filing passes.
  assert.equal(checkFiling(outcome, [a, kid('Z', 2, { parent: 'O-1' })], ctx({ board: board.map(t => (t.id === 'B' ? { ...t, blockers: [] } : t)) })).ok, true);
});

test('a wait on an outcome in a work stream that is off is a note, not a fault', () => {
  const OFF = { id: 'side', mode: 'off' };
  const other = { id: 'O-3', title: 'Parent: elsewhere', parent: null, blockers: [] }, c = kid('C', 1, { parent: 'O-3' });
  const outcome = { ...head, blockers: ['O-3'] };
  const r = checkFiling(outcome, [kid('A', 1), kid('B', 2)], ctx({ board: [outcome, other, c], streamOf: t => (['O-3', 'C'].includes(t.id) ? OFF : LIVE) }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.notes, [{ ticket: 'O-1', rule: 'wait-off', stream: 'side', waitsOn: 'O-3', text: 'waits on O-3, in work stream side, which is off: the wait ends only when that work stream is live again' }]);
  // A finished outcome holds nothing: no note.
  assert.deepEqual(checkFiling(outcome, [kid('A', 1), kid('B', 2)], ctx({ board: [outcome, { ...other, stage: 'done' }], streamOf: t => (t.id === 'O-3' ? OFF : LIVE) })).notes, []);
});

test('filesTickets reads whether filing is the job of the ticket, not whether the words file and ticket stand in one line', () => {
  const done = l => ({ body: `Goal\n\n## Done when\n- ${l}` });
  for (const l of ['Each confirmed fault has its own ticket on the board', 'Open one ticket per broken page', 'The fixes are filed as tickets', 'Fixes filed as tickets', 'Every fix is filed with a proof on its line', 'File one ticket for each gap', 'This ticket files one outcome', 'A ticket exists for each gap found']) assert.equal(filesTickets(done(l)), true, l);
  for (const l of ['The config file lists each ticket', 'The export writes a file for every ticket', 'A test files a ticket for a known repository', 'A broken step files its fix ticket in the right repository', 'File names show on each ticket', 'The old file finds of the outcome are gone', 'This ticket files no ticket']) assert.equal(filesTickets(done(l)), false, l);
  assert.equal(filesTickets({ body: 'File one ticket for each gap you find.' }), true, 'a body with no Done when');
  assert.equal(filesTickets({ body: 'The engine files no other ticket for this alarm.\nFix it, or open that ticket again.' }), false);
});
