// An agent run that must wait for other tickets ends with status waiting: they become its blockers and the run is withdrawn.
// Nothing is asked, so a status is never shown to the owner as a question, and a real question is untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob, executeRun } from '../src/runner.mjs';
import { holdReason } from '../src/router.mjs';
import { keyLines } from '../src/outcomes.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { planWait } from '../src/wait-link.mjs';
import { parseResult, CONTRACT } from '../adapters/agent/result.mjs';

const MAKE = { id: 'make', kind: 'agent', index: '/b.md' };
const waits = (on, reason = 'the owner said to wait behind them') => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on, reason } }); };
function world(act) {
  const db = open(':memory:');
  for (const id of ['T-2', 'T-3']) db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open' });
  db.upsertTicket({ id: 'T-1', source: 'local', title: 'Pick the suggestions', job: 'build', intent: 'open' });
  const told = [];
  const adapters = { tracker: local({ db }), agent: { run: async ({ instructions }) => { told.push(instructions.join('\n')); return act(told.length); } } };
  db.startRun({ id: 'r', ticket: 'T-1', job: 'build' });
  const go = () => runJob(db, { run: 'r', runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters });
  return { db, go, told };
}

test('the RESULT line takes status waiting with the tickets it waits for', () => {
  assert.deepEqual(parseResult('RESULT: {"status":"waiting","result":"waits for the reviews","waitsOn":["T-2"]}').waitsOn, ['T-2']);
});

test('a run that waits links its blockers, asks nothing, and leaves the ticket ready behind them', async () => {
  const { db, go } = world(() => waits(['T-2', 'T-3', 'T-1']));
  const res = await go();
  assert.equal(res.state, 'withdrawn');
  assert.deepEqual(res.on, ['T-2', 'T-3'], 'the ticket never waits on itself');
  assert.equal(db.openQuestion('T-1'), null, 'no question for the owner');
  assert.deepEqual(db.ticket('T-1').blockers, ['T-2', 'T-3']);
});

test('the whole run ends withdrawn, and the ticket is ready, held by its new blockers', async () => {
  const { db } = world(() => waits(['T-2']));
  const engine = { adapters: { tracker: local({ db }), agent: { run: async () => waits(['T-2']) } }, runbooks: { build: { id: 'build', steps: [MAKE] } }, code: {}, waits: {}, rules: {}, policy: {} };
  const res = await executeRun(db, 'r', engine);
  assert.equal(res.state, 'cancelled');
  assert.equal(db.run('r').end_reason, 'withdrawn');
  assert.equal(db.run('r').withdrawn_by, 'waits');
  assert.equal(db.ticket('T-1').stage, 'ready', 'a withdrawal is no stop');
  assert.equal(holdReason(db, db.ticket('T-1'))?.code, 'blocked');
  assert.equal(db.openQuestion('T-1'), null);
});

test('a wait that names no ticket goes back once, then fails the step', async () => {
  const { db, go, told } = world(n => (n === 1 ? waits([]) : waits([' '])));
  const res = await go();
  assert.equal(res.state, 'failed');
  assert.match(told[1], /named no ticket to wait for/);
  assert.equal(db.openQuestion('T-1'), null);
});

test('a real question with no choices is still asked', async () => {
  const { db, go } = world(() => { throw Object.assign(new Error('agent blocked'), { kind: 'fatal', blocked: true, question: { text: 'Which domain should the site use?', choices: [], suggestion: 'The one you own now', evidence: ['two are registered'], files: [], lost: [] } }); });
  const res = await go();
  assert.equal(res.state, 'waiting');
  assert.match(db.openQuestion('T-1').body.text, /Which domain/);
});

test('a wait on a ticket in no work stream is refused, and taken once the ticket has a parent', async () => {
  const lanes = [{ id: 'code', key: 'repo', values: ['app'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1, mode: 'live' }];
  const { db, told } = world(() => waits(['T-9']));
  db.upsertTicket({ id: 'P', source: 'local', title: 'Outcome', job: 'review', intent: 'open', repo: 'app' });
  db.upsertTicket({ id: 'T-9', source: 'local', title: 'Prerequisite', job: 'build', intent: 'open', repo: 'app' });
  let calls = 0;
  const agent = { run: async ({ instructions }) => {
    told.push(instructions.join('\n'));
    if (++calls === 2) db.upsertTicket({ id: 'T-9', source: 'local', parent: 'P' });
    return waits(['T-9']);
  } };
  const res = await runJob(db, { run: 'r', runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters: { tracker: local({ db }), agent }, rules: { lanes } });
  assert.match(told.at(-1), /T-9 is in no work stream/);
  assert.equal(res.state, 'withdrawn');
  assert.deepEqual(db.ticket('T-1').blockers, ['T-9']);
});

test('a wait that would make two outcomes wait on each other is refused, and no link is written', async () => {
  const { db, told } = world(() => waits(['B-1']));
  for (const [id, parent, blockers] of [['A', null, []], ['B', null, ['A']], ['B-1', 'B', []]]) db.upsertTicket({ id, parent, blockers, source: 'local', title: id, job: parent ? 'build' : 'review', intent: 'open' });
  db.upsertTicket({ id: 'T-1', source: 'local', parent: 'A' });
  let calls = 0;
  const agent = { run: async ({ instructions }) => { told.push(instructions.join('\n')); if (++calls > 1) return { status: 'done', result: 'left to the later outcome' }; return waits(['B-1']); } };
  await runJob(db, { run: 'r', runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters: { tracker: local({ db }), agent } });
  assert.match(told.at(-1), /would wait on each other/);
  assert.deepEqual(db.ticket('T-1').blockers ?? [], []);
});

// A ticket it needs under another outcome links the two outcomes, not the two tickets.
function outcomes() {
  const { db, told } = world(() => waits(['B-1']));
  for (const [id, parent] of [['A', null], ['B', null], ['A-2', 'A'], ['B-1', 'B']]) db.upsertTicket({ id, parent, source: 'local', title: id, job: parent ? 'build' : 'review', intent: 'open' });
  db.upsertTicket({ id: 'T-1', source: 'local', parent: 'A' });
  return { db, told };
}

test('a wait on a ticket under another outcome makes the whole outcome wait, and links no ticket', async () => {
  const { db } = outcomes();
  const res = await runJob(db, { run: 'r', runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters: { tracker: local({ db }), agent: { run: async () => waits(['B-1']) } } });
  assert.equal(res.state, 'withdrawn');
  assert.deepEqual(db.ticket('T-1').blockers ?? [], [], 'no ticket link');
  assert.deepEqual(db.ticket('A').blockers, ['B'], 'the outcome link');
  assert.match(db.entries('T-1', 'note').at(-1).body.text, /the whole outcome waits: A waits on B/);
  assert.equal(holdReason(db, db.ticket('A-2'))?.code, 'blocked', 'everything under the outcome waits');
});

test('a wait inside one outcome links the ticket as before', async () => {
  const { db } = outcomes();
  const res = await runJob(db, { run: 'r', runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters: { tracker: local({ db }), agent: { run: async () => waits(['A-2']) } } });
  assert.equal(res.state, 'withdrawn');
  assert.deepEqual(db.ticket('T-1').blockers, ['A-2']);
  assert.deepEqual(db.ticket('A').blockers ?? [], []);
});

test('an outcome wait that would close a loop between outcomes is refused, and no link is written', async () => {
  const { db, told } = outcomes();
  db.upsertTicket({ id: 'B', source: 'local', blockers: ['A'] });
  let calls = 0;
  const agent = { run: async ({ instructions }) => { told.push(instructions.join('\n')); return ++calls > 1 ? { status: 'done', result: 'left to the later outcome' } : waits(['B-1']); } };
  await runJob(db, { run: 'r', runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters: { tracker: local({ db }), agent } });
  assert.match(told.at(-1), /would wait on each other/);
  assert.deepEqual(db.ticket('T-1').blockers ?? [], []);
  assert.deepEqual(db.ticket('A').blockers ?? [], []);
});

test('a build is told before it waits that a ticket under another outcome makes its whole outcome wait', () => {
  assert.match(CONTRACT, /A ticket under another outcome links the two outcomes instead, so this whole outcome waits; your branch is kept\./);
  assert.match(CONTRACT, /never takes that link: it moves into the other outcome/);
});

// The fix outcome (config filing.alarms.under) never takes an outcome link: the nit under it moves to the outcome
// at the other end, and the wait there is a ticket link.
const HOME = { filing: { alarms: { under: 'NITS' } } };
function withNits() {
  const { db, told } = world(() => waits(['A-1']));
  db.upsertTicket({ id: 'NITS', source: 'local', title: 'Parent: nits', job: 'review', intent: 'open', body: 'Goal\n\nDone when:\n- Nits are fixed' });
  db.upsertTicket({ id: 'A', source: 'local', title: 'Parent: a', job: 'review', intent: 'open', body: 'Goal\n\nDone when:\n- First thing\n- Second thing' });
  keyLines(db);
  const key = (o, n) => db.lines(o).find(l => l.line === n).key;
  db.upsertTicket({ id: 'A-1', source: 'local', title: `Work [${key('A', 2)}]`, job: 'build', parent: 'A', outcome: 'A', intent: 'open' });
  db.upsertTicket({ id: 'T-1', source: 'local', title: `A nit [${key('NITS', 1)}]`, job: 'build', parent: 'NITS', outcome: 'NITS', line: 1, intent: 'open' });
  return { db, told, key };
}
const go = (db, adapters, rules = HOME) => runJob(db, { run: 'r', runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters, rules });

test('a nit that waits on a ticket of another outcome moves there and waits with a ticket link', async () => {
  const { db, key } = withNits();
  const res = await go(db, { tracker: local({ db }), agent: { run: async () => waits(['A-1']) } });
  assert.equal(res.state, 'withdrawn');
  const t = db.ticket('T-1');
  assert.equal(t.parent, 'A');
  assert.equal(t.line, 2, "the Done-when line of the ticket at the other end");
  assert.equal(t.title, `A nit [${key('A', 2)}]`, 'the line key swapped');
  assert.deepEqual(t.blockers, ['A-1'], 'a plain ticket link');
  assert.deepEqual(db.ticket('NITS').blockers ?? [], []);
  assert.deepEqual(db.ticket('A').blockers ?? [], []);
  assert.match(db.entries('T-1', 'note').find(n => /^Moved from NITS to A, line 2/.test(n.body.text)).body.text, /A-1/);
  assert.deepEqual(db.children('NITS').map(c => c.id), [], 'it left the fix outcome');
  assert.equal(db.children('A').find(c => c.id === 'T-1').line, 2, 'it counts on the line for the filing check');
});

test('a ticket that waits on a nit of the fix outcome has the nit moved to its own outcome', async () => {
  const { db, key } = withNits();
  db.upsertTicket({ id: 'N-2', source: 'local', title: `Other nit [${key('NITS', 1)}]`, job: 'build', parent: 'NITS', outcome: 'NITS', line: 1, intent: 'open' });
  db.upsertTicket({ id: 'T-1', source: 'local', title: `Mine [${key('A', 1)}]`, job: 'build', parent: 'A', outcome: 'A', line: 1 });
  const res = await go(db, { tracker: local({ db }), agent: { run: async () => waits(['N-2']) } });
  assert.equal(res.state, 'withdrawn');
  assert.equal(db.ticket('N-2').parent, 'A');
  assert.equal(db.ticket('N-2').line, 1);
  assert.match(db.ticket('N-2').title, new RegExp(`\\[${key('A', 1)}\\]$`));
  assert.deepEqual(db.ticket('T-1').blockers, ['N-2']);
  assert.deepEqual(db.ticket('A').blockers ?? [], []);
  assert.deepEqual(db.ticket('NITS').blockers ?? [], []);
});

test('a tracker that cannot move the nit fails as other tracker faults do, and links no outcome', async () => {
  const { db } = withNits();
  const tracker = { block: async () => {}, unblock: async () => {} };
  await assert.rejects(go(db, { tracker, agent: { run: async () => waits(['A-1']) } }), /cannot move T-1 under A/);
  assert.equal(db.ticket('T-1').parent, 'NITS');
  assert.deepEqual(db.ticket('NITS').blockers ?? [], []);
  assert.deepEqual(db.ticket('A').blockers ?? [], []);
});

test('a nit move that would make outcomes wait on each other is refused', async () => {
  const { db, told } = withNits();
  db.upsertTicket({ id: 'A-1', source: 'local', blockers: ['T-1'] }); // by hand: A-1 already waits on the nit
  let calls = 0;
  const agent = { run: async ({ instructions }) => { told.push(instructions.join('\n')); return ++calls > 1 ? { status: 'done', result: 'left' } : waits(['A-1']); } };
  await go(db, { tracker: local({ db }), agent });
  assert.match(told.at(-1), /would wait on each other|would wait on itself/);
  assert.equal(db.ticket('T-1').parent, 'NITS', 'not moved');
  assert.deepEqual(db.ticket('T-1').blockers ?? [], []);
});

test('with no fix outcome configured, a nit-like ticket still links the outcomes as before', async () => {
  const { db } = withNits();
  await go(db, { tracker: local({ db }), agent: { run: async () => waits(['A-1']) } }, {});
  assert.equal(db.ticket('T-1').parent, 'NITS');
  assert.deepEqual(db.ticket('NITS').blockers, ['A']);
});

test('the open nits a moved nit is linked to move with it, so no link is left across the two outcomes', async () => {
  const { db } = withNits();
  const nit = (id, more = {}) => db.upsertTicket({ id, source: 'local', title: id, job: 'build', parent: 'NITS', outcome: 'NITS', intent: 'open', ...more });
  nit('N-2'); nit('N-3', { blockers: ['T-1'] }); nit('N-4');
  db.upsertTicket({ id: 'T-1', source: 'local', blockers: ['N-2'] });
  await go(db, { tracker: local({ db }), agent: { run: async () => waits(['A-1']) } });
  for (const id of ['T-1', 'N-2', 'N-3']) assert.equal(db.ticket(id).parent, 'A', `${id} moved`);
  assert.equal(db.ticket('N-4').parent, 'NITS', 'a nit with no link stays');
  assert.deepEqual(db.ticket('N-3').blockers, ['T-1']);
});

test('the fix outcome itself never waits on another outcome, and no outcome waits on it', () => {
  const { db } = withNits();
  for (const [w, b] of [['NITS', 'A-1'], ['A-1', 'NITS'], ['NITS', 'A']]) {
    const p = planWait(db, db.tickets(), 'NITS', w, b);
    assert.match(p.problem ?? '', /never takes an outcome link/, `${w} on ${b}`);
    assert.equal(p.move, null);
  }
  assert.equal(planWait(db, db.tickets(), 'NITS', 'NITS', 'T-1').problem, null, 'its own ticket is its own work');
});

// A done ticket holds nothing: a wait on it put the ticket back in line at once, again and again (live, 2026-12-23).
test('a wait on a done ticket goes back once with its state and merged pull request, links nothing and starts no new run', async () => {
  const { db, go, told } = world(n => (n === 1 ? waits(['T-2']) : { status: 'done', result: 'went on' }));
  db.upsertTicket({ id: 'T-2', source: 'local', intent: 'closed' });
  db.addEvent({ key: 'e:1', source: 'github', type: 'pr.merged', ticket: 'T-2', payload: { number: 77 } }, { handled: true });
  const res = await go();
  assert.notEqual(res.state, 'withdrawn');
  assert.match(told[1], /T-2 is already done or cancelled, its result is in merged pull request 77/);
  assert.deepEqual(db.ticket('T-1').blockers ?? [], []);
  assert.equal(told.length, 2, 'one answer back to the agent');
});

test('the same wait on a done ticket again holds the step for a recheck: no fault, no question', async () => {
  const { db, go } = world(() => waits(['T-2']));
  db.upsertTicket({ id: 'T-2', source: 'local', intent: 'closed' });
  const res = await go();
  assert.equal(res.state, 'waiting');
  assert.ok(res.retryAt > db.now());
  assert.equal(db.openQuestion('T-1'), null, 'no question for the owner');
  assert.deepEqual(db.ticket('T-1').blockers ?? [], []);
});

test('a wait on one open and one done ticket keeps the open one only', async () => {
  const { db, go } = world(() => waits(['T-2', 'T-3']));
  db.upsertTicket({ id: 'T-2', source: 'local', intent: 'closed' });
  const res = await go();
  assert.equal(res.state, 'withdrawn');
  assert.deepEqual(res.on, ['T-3']);
  assert.deepEqual(db.ticket('T-1').blockers, ['T-3']);
});
