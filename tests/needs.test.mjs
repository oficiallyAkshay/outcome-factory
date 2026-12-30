// Where a job may run: `has` of a place covers `needs` of the job (src/needs.mjs). The names in these tests are made up: the code knows none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { checkSheet, needsOf, hasOf, jobNeedsOf } from '../src/needs.mjs';
import { checkConfig } from '../src/workflows.mjs';
import { validate } from '../src/schema.mjs';
import { seats, placeRun, roomHere, cells } from '../src/place.mjs';
import { moveOn, failedAt } from '../adapters/agent/cells.mjs';
import { PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { remoteOf, reachOf, needsNote, PLACE } from '../adapters/agent/remote.mjs';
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
  assert.deepEqual(needsOf(db, ticket(db, { labels: [] }), far()), [], 'a step\'s answer is kept nowhere on the ticket');
});

test('the needs of a runbook are those of its steps and of the runbooks it reaches', () => {
  const books = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', needs: ['gpu'] }, { id: 'b', kind: 'workflow', workflow: 'child' }] }, child: { id: 'child', steps: [{ id: 'c', kind: 'agent', needs: ['gpu', 'lab'] }, { id: 'd', kind: 'workflow', workflow: 'build' }] }, plain: { id: 'plain', steps: [{ id: 'a', kind: 'agent' }] } };
  assert.deepEqual(jobNeedsOf(books), { build: ['gpu', 'lab'], child: ['gpu', 'lab'] });
  const agent = routedAgent({ r: { path: '/x', github: 'o/r' } }, { remoteSlots: slots() });
  agent.setRunbooks(books);
  const db = board();
  assert.equal(placeRun(db, ticket(db), { remote: agent.remoteSlots, total }), 'remote', 'a need places nothing');
  assert.equal(placeRun(db, ticket(db, { job: 'plain' }), { remote: agent.remoteSlots, total }), 'remote');
  assert.deepEqual(validate('runbook', { id: 'x', steps: [{ id: 'a', kind: 'agent', index: 'a.md', needs: ['gpu'] }] }), []);
});

test('an outcome review and a proof check need the live board, by their kind alone, and run on this machine as side jobs', () => {
  const review = { id: 'review', steps: [{ id: 'judge', kind: 'agent' }] }, books = { review, 'proof-check': PROOF_RUNBOOK, build: { id: 'build', steps: [{ id: 'make', kind: 'agent' }] } };
  assert.deepEqual(jobNeedsOf(books), { review: ['board-data'], 'proof-check': ['board-data'] }, 'a runbook that declares nothing still has the need of its kind');
  const agent = routedAgent({ r: { path: '/x', github: 'o/r' } }, { remoteSlots: slots() });
  agent.setRunbooks(books);
  const db = board(), t = ticket(db, { job: 'review' });
  cell(db);
  assert.equal(placeRun(db, t, { remote: agent.remoteSlots, total }), 'local', 'free places elsewhere take no review');
  assert.equal(placeRun(db, ticket(db), { remote: agent.remoteSlots, total }), 'burst', 'a build takes the free cell first');
});

test('a step that says it cannot run on its place moves the run on: the card names the next places and the reason, and it takes no local slot', () => {
  const L = layoutOf([{ id: 'main', catchAll: true, slots: 4 }], total, []);
  const card = (db, remote, n = total) => explainer(db, L, { seat: () => seats(db, { remote, total: n }) })(db.ticket('T-1'));
  const w = board(), far = remoteOf(slots());
  ticket(w); cell(w);
  assert.ok(w.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'main', ttl: 600_000, runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'x.md' }] } }));
  w.kv(`${PLACE}T-1#1`, 'remote');
  moveOn(w, 'T-1#1', 'it draws', far);
  w.setStep('T-1#1', 'build/make', 'waiting', { kind: 'transient', remote: true, error: 'the step needs gpu', until: { kind: 'time', at: w.now() } });
  w.moveRun('T-1#1', ['running'], 'waiting');
  w.kvJson(`burst:cell:c1`, { id: 'c1', state: 'up', url: 'c1.example.invalid', run: 'X#1' }); // the one cell is busy
  assert.match(card(w, far), /waits for a free slot on a Railway cell: the other machine could not run it \(it draws\)/);
  assert.equal(w.entries('T-1', 'note').filter(e => e.key.startsWith('needs:')).length, 0, 'nothing is kept on the ticket');
  assert.equal(roomHere(w, w.run('T-1#1'), { remote: far, total }), false, 'it takes no local slot');
});

test('the places a run failed on die with the run, and the ticket\'s next run starts from the first place', () => {
  const db = board(), far = remoteOf(slots());
  ticket(db);
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'main', ttl: 600_000, runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent' }] } }));
  db.kv(`${PLACE}T-1#1`, 'remote');
  moveOn(db, 'T-1#1', 'it needs gpu', far);
  cells(db);
  assert.equal(failedAt(db, 'T-1#1').length, 1, 'kept while the run is open');
  db.moveRun('T-1#1', ['running'], 'failed'); cells(db);
  assert.deepEqual(failedAt(db, 'T-1#1'), []);
  assert.equal(placeRun(db, db.ticket('T-1'), { remote: far, total }), 'remote');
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
  assert.equal(placeRun(db, ticket(db, { repo: 'odd' }), { remote: both, total }), 'remote', 'the lists place nothing: the other machine is tried first');
  assert.equal(placeRun(db, ticket(db, { repo: 'b' }), { remote: mixed, total }), 'remote');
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

test('a ticket with a browser block needs the browser, with no label and whatever its words say; the need places nothing', () => {
  const db = board(), far = remoteOf(slots()), block = j => `Words.\n\n\`\`\`browser\n${j}\n\`\`\`\n`;
  const withBlock = ticket(db, { body: block('{ "apps": ["repo"] }') });
  const need = needsOf(db, withBlock, far);
  assert.equal(need.length, 1);
  assert.ok(far.has.here.includes(need[0]) && !far.has.other.includes(need[0]), 'the name is data: only this machine has it');
  assert.equal(placeRun(db, withBlock, { remote: far, total }), 'remote', 'the other machine is tried first; it moves the run on if it cannot');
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

test('a far machine whose list holds the engine is told how to reach it; this machine and a machine without it are not', async () => {
  const { needsNote, ENGINE_LINK } = await import('../adapters/agent/remote.mjs');
  const has = { here: ['engine', 'board-data'], other: ['mac', 'engine'], cells: [] };
  assert.ok(needsNote({ has }, 'other').endsWith(ENGINE_LINK));
  assert.ok(!needsNote({ has }, 'cells').includes('OF_ENGINE_ADDRESS'));
  assert.ok(!needsNote({ has }, 'here').includes('OF_ENGINE_ADDRESS'));
});

test('a far machine with the board data is told of its copy, before the engine link', async () => {
  const { needsNote, ENGINE_LINK, BOARD_COPY } = await import('../adapters/agent/remote.mjs');
  const has = { here: ['engine', 'board-data'], other: ['mac', 'engine', 'board-data'], cells: ['engine'] };
  assert.ok(needsNote({ has }, 'other').endsWith(BOARD_COPY + ENGINE_LINK));
  assert.ok(!needsNote({ has }, 'cells').includes('OF_BOARD_COPY'));
  assert.ok(!needsNote({ has }, 'here').includes('OF_BOARD_COPY'));
  const only = needsNote({ has: { ...has, other: ['mac', 'board-data'] } }, 'other');
  assert.ok(only.endsWith(BOARD_COPY) && !only.includes('OF_ENGINE_ADDRESS'));
});

test('the engine link note says to wait out a restarting engine and to stay on the machine', async () => {
  const { ENGINE_LINK } = await import('../adapters/agent/remote.mjs');
  assert.match(ENGINE_LINK, /502, 503 or 504/);
  assert.match(ENGINE_LINK, /--retry /);
  assert.match(ENGINE_LINK, /"needs": \["engine"\]/);
});
