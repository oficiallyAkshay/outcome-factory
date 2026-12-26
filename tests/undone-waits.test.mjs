// A ticket filed for work a build left undone waits for that build's ticket (src/build-findings.mjs fileUndone), a chain's third
// leftover is folded into the newest open one, and the update links the leftovers already on the board (src/undone-blockers.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileUndone, filedBefore } from '../src/build-findings.mjs';
import { doneWhenDetail } from '../src/stage.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { blockUnbuiltLeftovers } from '../src/undone-blockers.mjs';

function setup() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'Outcome', body: 'Goal\n\n## Done when\n- It works', job: 'review', intent: 'open' });
  const add = (id, title, extra = {}) => db.upsertTicket({ id, source: 'test', title, parent: 'O-1', job: 'build', intent: 'open', repo: 'desk', line: 1, ...extra });
  return { db, add, adapters: { tracker: local({ db }) } };
}
const part = p => [{ part: p, repo: 'desk' }];
const MAKE = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] };
const SHIPS = { id: 'build', steps: [...MAKE.steps, { id: 'push', kind: 'code', run: 'github.push' },
  { id: 'pr', kind: 'code', run: 'github.pr.open' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] };

test('a leftover has its source as blocker, so it starts only after the source is done', async () => {
  const { db, add, adapters } = setup();
  add('B-1', 'Build the desk');
  const [f] = await fileUndone(db, adapters, db.ticket('B-1'), part('the exporter progress'));
  const kid = db.ticket(f.id);
  assert.deepEqual(kid.blockers, ['B-1']);
  assert.match(kid.body, /Waits for B-1/);
  assert.notEqual(db.ticket('B-1').stage, 'done');
  assert.ok(['new', 'waiting', 'ready'].includes(kid.stage));
  db.upsertTicket({ id: 'B-1', source: 'test', intent: 'closed' });
  assert.equal(db.ticket('B-1').stage, 'done');
});

test('a chain of three files no fourth ticket: the part is a Done when line of the newest open one', async () => {
  const { db, add, adapters } = setup();
  add('B-1', 'Build the desk', { intent: 'closed' });
  const [a] = await fileUndone(db, adapters, db.ticket('B-1'), part('part one'));
  const [b] = await fileUndone(db, adapters, db.ticket(a.id), part('part two'));
  const before = db.tickets().length;
  const [c] = await fileUndone(db, adapters, db.ticket(b.id), part('part three'));
  assert.equal(db.tickets().length, before, 'no fourth ticket exists');
  assert.notEqual(c.id, b.id);
  assert.match(db.ticket(c.id).body, /## Done when[^]*- part three/);
});

test('a leftover whose build began takes no part of a later one: the part is filed as its own ticket', async () => {
  const { db, add, adapters } = setup();
  add('B-1', 'Build the desk', { intent: 'closed' });
  const [a] = await fileUndone(db, adapters, db.ticket('B-1'), part('part one'));
  db.startRun({ id: `${a.id}#1`, ticket: a.id, job: 'build' });
  const [b] = await fileUndone(db, adapters, db.ticket(a.id), part('part two'));
  const body = db.ticket(a.id).body, [c] = await fileUndone(db, adapters, db.ticket(b.id), part('part three'));
  assert.ok(![a.id, b.id].includes(c.id));
  assert.equal(db.ticket(a.id).body, body);
  assert.deepEqual(db.ticket(c.id).blockers, [b.id]);
});

test('the update links an unbuilt leftover with an open source, once, and leaves a built one alone', async () => {
  const { db, add, adapters } = setup();
  add('B-1', 'Build the desk');
  add('B-2', 'Build what B-1 left undone: x');
  add('B-3', 'Build the rest');
  add('B-4', 'Build what B-3 left undone: y');
  db.startRun({ id: 'B-4#1', ticket: 'B-4', job: 'build' });
  assert.deepEqual(await blockUnbuiltLeftovers(db, adapters), ['B-2']);
  assert.deepEqual(db.ticket('B-2').blockers, ['B-1']);
  assert.deepEqual(db.ticket('B-4').blockers ?? [], []);
  assert.deepEqual(await blockUnbuiltLeftovers(db, adapters), [], 'once');
});

test('the card of a leftover says so when its source stops without being done', async () => {
  const { explainer } = await import('../src/router.mjs'), { layoutOf } = await import('../src/lanes.mjs');
  const { db, add, adapters } = setup();
  add('B-1', 'Build the desk');
  const [f] = await fileUndone(db, adapters, db.ticket('B-1'), part('the exporter progress'));
  db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build' }); db.moveRun('B-1#1', ['running'], 'failed'); db.refreshStage('B-1');
  assert.equal(db.ticket('B-1').stage, 'stopped');
  const card = explainer(db, layoutOf([{ id: 'all', catchAll: true, slots: 1 }]))(db.ticket(f.id));
  assert.match(card, /B-1 \(stopped\): B-1 stopped without being done, so this ticket does not start by itself/);
});

// The parts one build leaves open in one repository share a follow-up ticket, up to filing.leftoverParts (3).
const parts = (...p) => p.map(x => ({ part: x, repo: 'desk' }));
const lines = (db, id) => doneWhenDetail(db.ticket(id).body).map(l => l.text);
const ids = filed => filed.map(f => f.id);
function build() {
  const s = setup();
  s.add('B-1', 'Build the desk');
  s.kids = () => s.db.tickets().filter(t => !['O-1', 'B-1'].includes(t.id));
  s.file = (p, max, adapters = s.adapters) => fileUndone(s.db, adapters, s.db.ticket('B-1'), p, max);
  return s;
}

test('three parts of one repository make one ticket with three Done-when lines, and a fourth makes a second', async () => {
  const { db, kids, file } = build();
  const filed = await file(parts('one', 'two', 'three', 'four'));
  assert.equal(kids().length, 2);
  assert.deepEqual(lines(db, filed[0].id), ['one', 'two', 'three']);
  assert.deepEqual(ids(filed).slice(0, 3), [filed[0].id, filed[0].id, filed[0].id]);
  assert.deepEqual(lines(db, filed[3].id), ['four']);
  assert.match(db.ticket(filed[0].id).body, /these parts, listed under Done when/);
  assert.deepEqual(filedBefore(db, 'B-1').map(f => f.part), ['one', 'two', 'three', 'four'], 'the send-back names every part filed');
});

test('parts of two repositories make two tickets', async () => {
  const { db, kids, file } = build();
  const [a, b, c] = await file([{ part: 'one', repo: 'desk' }, { part: 'two', repo: 'phone' }, { part: 'three', repo: 'desk' }]);
  assert.equal(kids().length, 2);
  assert.equal(c.id, a.id);
  assert.equal(db.ticket(b.id).repo, 'phone');
  assert.deepEqual(lines(db, b.id), ['two']);
});

test('the chain rule never puts a part into a ticket of another repository', async () => {
  const { db, add, adapters } = setup();
  add('B-1', 'Build the desk', { intent: 'closed' });
  const [a] = await fileUndone(db, adapters, db.ticket('B-1'), part('part one'));
  const [b] = await fileUndone(db, adapters, db.ticket(a.id), part('part two'));
  const [c] = await fileUndone(db, adapters, db.ticket(b.id), [{ part: 'part three', repo: 'phone' }]);
  assert.ok(![a.id, b.id].includes(c.id));
  assert.equal(db.ticket(c.id).repo, 'phone');
});

test('a part from a later end of the same build joins its ticket', async () => {
  const { db, kids, file } = build();
  const [a] = await file(parts('one'));
  const [b] = await file(parts('two'));
  assert.equal(b.id, a.id);
  assert.equal(kids().length, 1);
  assert.deepEqual(lines(db, a.id), ['one', 'two']);
});

for (const [what, change] of [
  ['has a run', (db, id) => db.startRun({ id: `${id}#1`, ticket: id, job: 'build' })],
  ['is held', (db, id) => db.upsertTicket({ id, source: 'test', intent: 'held' })],
  ['lacks the build as a blocker', (db, id) => db.upsertTicket({ id, source: 'test', blockers: [] })],
  ['has a source that is done', db => db.upsertTicket({ id: 'B-1', source: 'test', intent: 'closed' })],
]) {
  test(`no part joins a follow-up ticket that ${what}`, async () => {
    const { db, kids, file } = build();
    const [a] = await file(parts('one'));
    change(db, a.id);
    const [b] = await file(parts('two'));
    assert.notEqual(b.id, a.id);
    assert.equal(kids().length, 2);
    assert.deepEqual(lines(db, a.id), ['one']);
  });
}

test('a retry after a failure between the ticket text and the note adds nothing twice, also into a full ticket', async () => {
  const { db, kids, file } = build();
  const [a] = await file(parts('one', 'two'));
  const add = db.addEntry;
  db.addEntry = e => { if (e.kind === 'note' && String(e.body.text).endsWith(': three')) throw new Error('disk full'); return add(e); };
  await assert.rejects(file(parts('one', 'two', 'three')), /disk full/);
  db.addEntry = add;
  const filed = await file(parts('one', 'two', 'three'));
  assert.deepEqual(ids(filed), [a.id, a.id, a.id]);
  assert.equal(kids().length, 1);
  assert.deepEqual(lines(db, a.id), ['one', 'two', 'three']);
});

test('a ticket text the tracker did not take throws, records nothing, and the retry adds the part once', async () => {
  const { db, kids, file, adapters } = build();
  const [a] = await file(parts('one'));
  await assert.rejects(file(parts('two'), 3, { tracker: { ...adapters.tracker, updateBody: async () => { throw new Error('tracker down'); } } }), /tracker down/);
  assert.deepEqual(lines(db, a.id), ['one']);
  assert.deepEqual(filedBefore(db, 'B-1').map(f => f.part), ['one']);
  await file(parts('two'));
  assert.equal(kids().length, 1);
  assert.deepEqual(lines(db, a.id), ['one', 'two']);
});

test('leftoverParts 1 files one ticket for each part', async () => {
  const { db, kids, file } = build();
  const filed = await file(parts('one', 'two'), 1);
  assert.equal(kids().length, 2);
  for (const f of filed) assert.deepEqual(lines(db, f.id), [f.part]);
  await file(parts('one', 'two'), 1);
  assert.equal(kids().length, 2, 'once');
});

test('a part joins as a Done-when line above a section under the list, and a longer line does not hold a shorter part', async () => {
  const { db, file } = build();
  const [a] = await file(parts('add tests for the desk'));
  db.upsertTicket({ id: a.id, source: 'test', body: `${db.ticket(a.id).body}\n\n## Notes\nKeep it small.` });
  await file(parts('add tests'));
  assert.deepEqual(lines(db, a.id), ['add tests for the desk', 'add tests']);
  assert.match(db.ticket(a.id).body, /## Notes\nKeep it small\.$/);
});

test('the build stays open when the tracker does not take a joined part', async () => {
  const { db, adapters } = build();
  db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build' });
  const res = await runJob(db, { run: 'B-1#1', runbook: MAKE, ticket: db.ticket('B-1'), code: {},
    adapters: { tracker: { ...adapters.tracker, updateBody: async () => { throw Object.assign(new Error('tracker down'), { kind: 'fatal' }); } }, agent: { run: async () => ({ status: 'done', result: 'ok', leftOut: [{ part: 'one', state: 'new', repo: 'desk' }, { part: 'two', state: 'new', repo: 'desk' }] }) } } });
  assert.notEqual(res.state, 'done');
  assert.notEqual(db.ticket('B-1').stage, 'done');
});

test('the config sets the limit of a build end', async () => {
  const { db, kids, adapters } = build();
  db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build' });
  const res = await runJob(db, { run: 'B-1#1', runbook: MAKE, ticket: db.ticket('B-1'), code: {}, rules: { filing: { leftoverParts: 2 } },
    adapters: { ...adapters, agent: { run: async () => ({ status: 'done', result: 'ok', leftOut: ['one', 'two', 'three'].map(p => ({ part: p, state: 'new', repo: 'desk' })) }) } } });
  assert.equal(res.state, 'done', res.error);
  assert.deepEqual(kids().map(k => lines(db, k.id).length).sort(), [1, 2]);
  const out = db.runSteps('B-1#1').find(s => s.output?.undoneFiled).output;
  assert.equal(out.undoneFiled.length, 2, 'each ticket once');
});

test('a shared ticket that finishes two of three parts merges those and stays open for the third', async () => {
  const { db, kids, file, adapters } = build();
  const [a] = await file(parts('one', 'two', 'three'));
  db.upsertTicket({ id: 'B-1', source: 'test', intent: 'closed' });
  const prs = [];
  const hub = { changed: async () => !prs.length, push: async () => 'pushed',
    openPr: async () => { prs.push({ merged: false }); return 'https://github.com/o/r/pull/10'; },
    pr: async () => { prs[0].merged = true; return { state: 'merged', checks: { pending: [], failing: [], cancelled: [] }, branch: null, head: 'h' }; } };
  const all = { ...adapters, githubFor: () => hub, agent: { run: async () => ({ status: 'done', result: 'Built one and two.', leftOut: [{ part: 'three', state: 'new', repo: 'desk' }] }) } };
  const { code, waits } = builtins(all);
  db.startRun({ id: `${a.id}#1`, ticket: a.id, job: 'build' });
  const res = await runJob(db, { run: `${a.id}#1`, runbook: SHIPS, ticket: db.ticket(a.id), code, waits, adapters: all });
  assert.equal(res.state, 'waiting', res.error);
  assert.ok(prs[0]?.merged, 'the two parts merged');
  assert.notEqual(db.ticket(a.id).stage, 'done');
  assert.equal(kids().length, 1, 'the third part is not filed again');
});
