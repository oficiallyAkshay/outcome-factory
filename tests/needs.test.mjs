// Where a job may run: `has` of a place covers `needs` of the job (src/needs.mjs). The names in these tests are made up: the code knows none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { checkSheet, needsOf, mayRun, hasOf, jobNeedsOf, recordNeed, needRow } from '../src/needs.mjs';
import { checkConfig } from '../src/workflows.mjs';
import { validate } from '../src/schema.mjs';
import { seats, placeRun, railwayFits, roomHere, cells, needWhy } from '../src/place.mjs';
import { PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { remoteOf, reachOf, needsNote, PLACE, STAYWHY } from '../adapters/agent/remote.mjs';
import { routedAgent } from '../src/engine.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { CELL, CELL_CLIENT } from '../src/burst.mjs';

const repoKeys = ['alpha', 'beta'];
const sheet = (o = {}) => ({ os: 'linux', repos: ['alpha'], minutes: null, browser: false, board: false, rewrite: false, vault: false, build: 'v1', ...o });
const slots = (o = {}) => ({ cmd: ['runner'], slots: 2, repos: ['r'], ...o });
const total = 4;
const board = () => { let t = 1000; return open(':memory:', { now: () => ++t }); };
const ticket = (db, o = {}) => { db.upsertTicket({ id: 'T-1', source: 'local', title: 'T', job: 'build', repo: 'r', intent: 'open', labels: [], blockers: [], ...o }); return db.ticket('T-1'); };
const cell = db => db.kv(`${CELL}c1`, JSON.stringify({ id: 'c1', state: 'up', url: 'c1.example.invalid', startedAt: 1, upAt: 1, idleSince: 1, run: null }));

test('a settings file with no lists loads, and only this machine has the signed-in browser and the live board', () => {
  assert.deepEqual(remoteOf(slots()).has, { here: ['signed-in-browser', 'board-data', 'engine', 'mac', 'desktop-app', 'long-run'], other: ['mac'], cells: [] });
  const file = has => ({ db: 'x.db', adapters: { agent: { remoteSlots: slots(has && { has }) } } });
  const faults = f => validate('config', f).filter(e => /remoteSlots/.test(e.path));
  assert.deepEqual(faults(file()), []);
  assert.deepEqual(faults(file({ other: ['signed-in-browser'] })), []);
  assert.deepEqual(faults(file({ moon: ['x'] })), [], 'an old list loads: the engine raises one alarm that it is not read');
  assert.deepEqual(hasOf(slots({ has: { other: ['signed-in-browser'] } })), { here: ['signed-in-browser', 'board-data', 'engine', 'mac', 'desktop-app', 'long-run'], other: ['mac'], cells: [] }, 'a list in the settings is not read');
});

test('no code of the engine compares a need with a name', () => {
  for (const f of ['src/needs.mjs', 'src/place.mjs', 'src/controller.mjs', 'src/router.mjs', 'adapters/agent/cells.mjs', 'adapters/agent/cli.mjs'])
    assert.doesNotMatch(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /['"`](?:signed-in-browser|desktop-app|board-data|long-run)['"`]/, f);
});

test('a job with no need runs anywhere; each declared field gives a need', () => {
  const db = board(), far = o => remoteOf(slots(o));
  assert.deepEqual(needsOf(db, ticket(db, { body: 'Open the page signed in on the Mac.' }), far()), []);
  assert.deepEqual(needsOf(db, ticket(db, { labels: ['needs:mac', 'bug'] }), far()), ['mac']);
  assert.deepEqual(needsOf(db, ticket(db), reachOf(far(), { r: { github: 'o/r', needs: ['lab'] } })), ['lab']);
  assert.deepEqual(needsOf(db, ticket(db), { ...far(), jobNeeds: { build: ['camera'] } }), ['camera']);
  recordNeed(db, 'T-1', ['tape'], { why: 'it reads a tape', step: 'build' });
  recordNeed(db, 'T-1', ['disk'], { why: 'and a disk' });
  assert.deepEqual(needsOf(db, ticket(db), far()), ['tape', 'disk'], 'a later answer adds to the first');
});

test('the needs of a runbook are those of its steps and of the runbooks it reaches', () => {
  const books = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', needs: ['gpu'] }, { id: 'b', kind: 'workflow', workflow: 'child' }] }, child: { id: 'child', steps: [{ id: 'c', kind: 'agent', needs: ['gpu', 'lab'] }, { id: 'd', kind: 'workflow', workflow: 'build' }] }, plain: { id: 'plain', steps: [{ id: 'a', kind: 'agent' }] } };
  assert.deepEqual(jobNeedsOf(books), { build: ['gpu', 'lab'], child: ['gpu', 'lab'] });
  const agent = routedAgent({ r: { path: '/x', github: 'o/r' } }, { remoteSlots: slots() });
  agent.setRunbooks(books);
  const db = board();
  assert.equal(mayRun(db, ticket(db), agent.remoteSlots, 'here'), false);
  assert.equal(mayRun(db, ticket(db, { job: 'plain' }), agent.remoteSlots, 'here'), true);
  assert.deepEqual(validate('runbook', { id: 'x', steps: [{ id: 'a', kind: 'agent', index: 'a.md', needs: ['gpu'] }] }), []);
});

test('an outcome review and a proof check need the live board, by their kind alone, and only this machine has it', () => {
  const review = { id: 'review', steps: [{ id: 'judge', kind: 'agent' }] }, books = { review, 'proof-check': PROOF_RUNBOOK, build: { id: 'build', steps: [{ id: 'make', kind: 'agent' }] } };
  assert.deepEqual(jobNeedsOf(books), { review: ['board-data'], 'proof-check': ['board-data'] }, 'a runbook that declares nothing still has the need of its kind');
  const agent = routedAgent({ r: { path: '/x', github: 'o/r' } }, { remoteSlots: slots() });
  agent.setRunbooks(books);
  const db = board(), t = ticket(db, { job: 'review' }), at = p => mayRun(db, t, agent.remoteSlots, p);
  cell(db);
  assert.deepEqual([at('here'), at('other'), at('cells')], [true, false, false]);
  assert.equal(placeRun(db, t, { remote: agent.remoteSlots, total }), 'local', 'free cells elsewhere take no review');
  assert.equal(placeRun(db, ticket(db), { remote: agent.remoteSlots, total }), 'remote', 'a build goes anywhere, the Production Mac first');
});

test('a need no place has, or only a full place, is a reason on the card of a ready and of a waiting ticket', () => {
  const L = layoutOf([{ id: 'main', catchAll: true, slots: 4 }], total, []);
  const card = (db, remote, n = total) => explainer(db, L, { seat: () => seats(db, { remote, total: n }) })(db.ticket('T-1'));
  const db = board();
  ticket(db); recordNeed(db, 'T-1', ['gpu']);
  assert.match(card(db, remoteOf(slots())), /^waits: it needs gpu: no machine has gpu\. It starts when a machine that has/);
  // A run whose step named the need: its place is gone, and it waits with the same reason.
  const w = board();
  ticket(w);
  assert.ok(w.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'main', ttl: 600_000, runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'x.md' }] } }));
  recordNeed(w, 'T-1', ['gpu'], { why: 'it draws', step: 'build/make' });
  w.setStep('T-1#1', 'build/make', 'waiting', { kind: 'transient', remote: true, error: 'the step needs gpu', until: { kind: 'time', at: w.now() } });
  w.moveRun('T-1#1', ['running'], 'waiting');
  assert.match(card(w, remoteOf(slots())), /no machine has gpu/);
  assert.equal(w.entries('T-1', 'note').find(e => e.key.startsWith('needs:')).body.text, 'The step build/make needs gpu, which its machine lacks: it draws');
  assert.equal(roomHere(w, w.run('T-1#1'), { remote: remoteOf(slots()), total }), false, 'it takes no local slot');
});

test('a need a step gave goes when the ticket is over, its text changes or a person answers', () => {
  for (const change of [db => ticket(db, { intent: 'closed' }), db => ticket(db, { body: 'new words' }), db => db.addEntry({ ticket: 'T-1', kind: 'answer', round: 1, body: { text: 'no gpu needed' } })]) {
    const db = board();
    ticket(db); recordNeed(db, 'T-1', ['gpu']); cells(db);
    assert.ok(needRow(db, 'T-1'), 'kept while nothing changed');
    change(db); cells(db);
    assert.equal(needRow(db, 'T-1'), null);
  }
});

test('the agent of a step is told what its place has, what others have, and how to name a need', () => {
  const far = remoteOf(slots({ railwayOnly: ['r'] }));
  assert.match(needsNote(far, 'other'), /has: mac\. Another machine has, and this one lacks: signed-in-browser, board-data, engine, desktop-app, long-run\..*"needs"/);
  assert.doesNotMatch(needsNote(far, 'cells'), /repo:/);
  assert.equal(needsNote(far, 'here'), '', 'a step here is told nothing while no other place has more');
  for (const needs of ['gpu', ['gpu', 'lab']]) assert.deepEqual(validate('result', { status: 'blocked', needs }), []);
  assert.ok(validate('result', { status: 'blocked', needs: ['two words'] }).length);
});

test('any repository with a GitHub address may go to a machine whose command takes one; another command keeps its list', () => {
  const repos = { a: { github: 'o/a' }, b: { github: 'o/b' }, odd: { github: 'under_score/x' } };
  const own = [process.execPath, CELL_CLIENT];
  const both = reachOf(remoteOf({ cmd: own, slots: 1, repos: ['a'] }), repos, null);
  assert.deepEqual([both.repos, both.cellRepos], [['a', 'b'], ['a', 'b']], 'the old list is not read, and a repository with no usable address stays');
  const mixed = reachOf(remoteOf({ cmd: ['runner'], slots: 1, repos: ['a'] }), repos, { railway: { image: { name: 'x' } } });
  assert.deepEqual([mixed.repos, mixed.cellRepos], [['a'], ['a', 'b']]);
  const db = board();
  assert.equal(placeRun(db, ticket(db, { repo: 'b' }), { remote: both, total }), 'remote');
  assert.equal(placeRun(db, ticket(db, { repo: 'odd' }), { remote: both, total }), 'local');
  assert.equal(placeRun(db, ticket(db, { repo: 'b' }), { remote: mixed, total }), 'local');
});

test('checkSheet accepts a whole sheet and names the field it refuses', () => {
  assert.ok(checkSheet(sheet(), { repos: repoKeys }));
  assert.throws(() => checkSheet(sheet({ extra: 1 }), { repos: repoKeys }), /"extra".*not a known field/);
  const { build, ...lacking } = sheet();
  assert.throws(() => checkSheet(lacking, { repos: repoKeys }), /"build" is missing/);
  assert.throws(() => checkSheet(sheet({ repos: [] }), { repos: repoKeys }), /"repos" is empty/);
  assert.throws(() => checkSheet(sheet({ repos: ['gamma'] }), { repos: repoKeys }), /"repos".*gamma/);
  assert.throws(() => checkSheet(sheet({ os: 'win' }), { repos: repoKeys }), /"os"/);
  assert.throws(() => checkSheet(sheet({ minutes: 0 }), { repos: repoKeys }), /"minutes"/);
  assert.throws(() => checkSheet(sheet({ browser: 'yes' }), { repos: repoKeys }), /"browser"/);
});

test('the runbook check takes a step with needs and refuses an item in an unlisted vault', () => {
  const step = extra => ({ runbooks: { a: { id: 'a', steps: [{ id: 'x', kind: 'code', run: 'shell', ...extra }] } }, workflows: {}, adapters: { agent: { secretVaults: ['ok'] } } });
  const code = { code: { shell: 1 } };
  assert.deepEqual(checkConfig(step({}), code), []);
  assert.deepEqual(checkConfig(step({ secrets: [{ vault: 'ok', item: 'i', field: 'f', env: 'X' }] }), code), []);
  assert.deepEqual(checkConfig(step({ needs: ['mac'] }), code), []);
  assert.match(checkConfig(step({ secrets: [{ vault: 'other', item: 'i', field: 'f', env: 'X' }] }), code)[0], /a\/x: .*vault "other".*secretVaults/);
});

test('every name the note offers an agent is on a machine, so a step that gives one is never held for good', () => {
  const note = needsNote({ has: hasOf() }, 'cells'), offered = [...note.matchAll(/"([a-z-]+)"(?= (?:is the|an app|more time))/g)].map(m => m[1]);
  assert.deepEqual(offered, ['engine', 'desktop-app', 'long-run']);
  for (const n of offered) assert.ok(Object.values(hasOf()).some(has => has.includes(n)), n);
});

test('a ticket with a browser block needs the browser, with no label and whatever its words say; one without is placed as before', () => {
  const db = board(), far = remoteOf(slots()), block = j => `Words.\n\n\`\`\`browser\n${j}\n\`\`\`\n`;
  const withBlock = ticket(db, { body: block('{ "apps": ["repo"] }') });
  const need = needsOf(db, withBlock, far);
  assert.equal(need.length, 1);
  assert.ok(far.has.here.includes(need[0]) && !far.has.other.includes(need[0]), 'the name is data: only this machine has it');
  assert.equal(mayRun(db, withBlock, far, 'other'), false, 'a ticket with a block is not placed on a machine with no browser flag');
  assert.equal(mayRun(db, withBlock, far, 'here'), true);
  assert.deepEqual(needsOf(db, ticket(db, { body: 'Open the page signed in on the Mac, with a browser.' }), far), []);
  assert.deepEqual(needsOf(db, ticket(db, { body: block('{ "apps": ["repo"] }'), labels: ['needs:' + need[0]] }), far), need, 'the label and the block give one need');
  assert.deepEqual(needsOf(db, ticket(db, { body: 'plain' }), far), []);
});

test('a block that is not valid JSON gives no need and one note on the ticket that names its line', () => {
  const db = board(), far = remoteOf(slots()), t = ticket(db, { body: 'a\n```browser\n{ nope\n```\n' });
  assert.deepEqual(needsOf(db, t, far), []);
  needsOf(db, t, far);
  const notes = db.entries('T-1', 'note').filter(n => /browser block/.test(n.body.text));
  assert.equal(notes.length, 1, 'once');
  assert.match(notes[0].body.text, /line 3/);
});
