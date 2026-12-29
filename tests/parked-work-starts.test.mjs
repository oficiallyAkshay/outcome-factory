// Work the owner put off, and started again. The repositories, packages, commands and tickets here are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { restartCheck } from '../src/restart-gate.mjs';
import { createController } from '../src/controller.mjs';
import { keyOf, isOff, startNotNow } from '../src/not-now.mjs';
import { startSetup, isOff as npmOff, running } from '../src/npm-setup.mjs';
import { releaseTickets } from '../src/npm-run.mjs';
import { local } from '../adapters/tracker/local.mjs';

const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
const rules = { classes: ['owner', 'accounts', 'other'], cards: { npm: true } };
const CMDS = ['git branch -d old-work'];
const PKG = 'acme-widgets';
const npm = { package: PKG, repo: 'acme/widgets', workflow: 'release.yml', environment: '' };
const files = { '.github/workflows/release.yml': 'name: release', 'package.json': JSON.stringify({ name: PKG }) };
const blocked = question => Object.assign(new Error('agent blocked'), { kind: 'fatal', blocked: true, question: { evidence: ['seen'], files: [], lost: [], suggestion: 'Ask', choices: [], ...question } });
const cmdQuestion = blocked({ text: 'Remove the old branch?', choices: [{ label: 'Delete it', description: 'Removes it.' }, { label: 'Leave it archived', description: 'Keeps it.' }], suggestion: 'Delete it', commands: CMDS });
const npmQuestion = blocked({ text: 'Can the release publish to npm?', npm });
const KEY = keyOf({ commands: CMDS }, 'widgets');

const exec = (db, id, run) => executeRun(db, `${id}#1`, { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: { run },
  githubFor: () => ({ slug: 'acme/widgets', fileText: async p => files[p] ?? null }), npm: { registry: async () => ({ found: false }) } } });
async function putOffBoard(question, choice) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'local', title: 'Do it', job: 'build', repo: 'widgets' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  await exec(db, 'T-1', async () => { throw question; });
  assert.ok(answer(db, 'T-1', { round: 1, choice }));
  return db;
}
// The run goes on after the answer and ends done with `out`.
async function end(db, out = {}) {
  db.moveRun('T-1#1', ['waiting'], 'running');
  const r = await exec(db, 'T-1', async () => ({ status: 'done', result: 'ended', leftOut: [], ...out }));
  assert.equal(r.state, 'done', JSON.stringify(r));
}
const parked = async (question, choice) => { const db = await putOffBoard(question, choice); await end(db); assert.equal(db.ticket('T-1').intent, 'held'); return db; };
const closed = async (question, choice) => { const db = await putOffBoard(question, choice); db.moveRun('T-1#1', ['waiting', 'queued', 'running'], 'done'); db.setIntent('T-1', 'closed'); return db; };
const down = db => ({ tracker: { ...local({ db }), create: async () => { throw new Error('the tracker is down'); } } });
const others = db => db.tickets().filter(t => t.id !== 'T-1');

test('parked npm work that the owner starts passes the restart check', async () => {
  const db = await parked(npmQuestion, 'Not now');
  assert.deepEqual(await startSetup(db, PKG, { adapters: { tracker: local({ db }) } }), ['T-1']);
  const g = restartCheck(db, db.ticket('T-1'));
  assert.equal(g.ok, true, g.cause);
});

test('a parked Not now entry that the owner starts passes the restart check before any new answer', async () => {
  const db = await parked(cmdQuestion, 'Leave it archived');
  await startNotNow(db, KEY, { adapters: { tracker: local({ db }) } });
  const g = restartCheck(db, db.ticket('T-1'));
  assert.equal(g.ok, true, g.cause);
});

test('a filing that fails keeps the Not now entry, and a second press files one ticket', async () => {
  const db = await closed(cmdQuestion, 'Leave it archived');
  await assert.rejects(startNotNow(db, KEY, { adapters: down(db) }));
  assert.equal(isOff(db, KEY), true);
  const r = await startNotNow(db, KEY, { adapters: { tracker: local({ db }) } });
  assert.equal(r.opened.length, 1);
  assert.equal(others(db).length, 1);
});

test('a filing that fails keeps the npm put-off and records no setup, and a second press files one ticket', async () => {
  const db = await closed(npmQuestion, 'Not now');
  await assert.rejects(startSetup(db, PKG, { adapters: down(db) }));
  assert.equal(npmOff(db, PKG), true);
  assert.equal(running(db, PKG), false);
  assert.equal((await startSetup(db, PKG, { adapters: { tracker: local({ db }) } })).length, 1);
  assert.equal(others(db).length, 1);
});

test('the release of a setup started for a done ticket goes to the new ticket', async () => {
  const db = await closed(npmQuestion, 'Not now');
  const [made] = await startSetup(db, PKG, { adapters: { tracker: local({ db }) } });
  assert.deepEqual(releaseTickets(db, PKG), [made]);
});

test('Set up npm on a ticket whose run has not ended gives that run the order', async () => {
  const db = await putOffBoard(npmQuestion, 'Not now');
  assert.deepEqual(await startSetup(db, PKG, { adapters: { tracker: local({ db }) } }), ['T-1']);
  assert.ok(db.entries('T-1', 'instruction').some(x => /started the npm setup/.test(x.body.text)));
  assert.equal(others(db).length, 0);
});

test('a run that finished its other work after a Not now ends done', async () => {
  const db = await putOffBoard(cmdQuestion, 'Leave it archived');
  await end(db, { met: [{ line: 1, evidence: 'read back' }] });
  assert.equal(db.ticket('T-1').stage, 'done');
});

test('a ticket with a merged pull request is never parked', async () => {
  const db = await putOffBoard(cmdQuestion, 'Leave it archived');
  db.addEvent({ key: 'engine:merged:T-1#1:5', source: 'engine', type: 'pr.merged', ticket: 'T-1', payload: { number: 5 } }, { handled: true });
  await end(db);
  assert.equal(db.ticket('T-1').stage, 'done');
});

test('a restart with a note on a done outcome opens it again and files no second outcome', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'local', job: 'review', title: 'Outcome' });
  db.setIntent('O-1', 'closed');
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, paused: true, adapters: { tracker: local({ db }) } });
  db.addEvent({ key: 'r1', source: 'ui', type: 'restart', ticket: 'O-1', payload: { note: 'One line is not met.' } });
  await c.tick();
  await c.settle();
  assert.notEqual(db.ticket('O-1').stage, 'done');
  assert.equal(db.tickets().length, 1);
  assert.ok(db.entries('O-1', 'note').some(n => /not met/.test(n.body.text)));
});

test('a second put-off and start of the same package files a second ticket', async () => {
  const db = await closed(npmQuestion, 'Not now');
  const adapters = { tracker: local({ db }) };
  const [first] = await startSetup(db, PKG, { adapters });
  db.addEntry({ ticket: first, kind: 'not-now', key: `not-now:off:npm:${PKG}:3`, body: { key: `npm:${PKG}`, off: true, at: db.now(), ticket: first } });
  db.addEntry({ ticket: 'T-1', kind: 'npm-setup', key: `npm-setup:asked:${PKG}:9`, body: { package: PKG, ticket: 'T-1', state: 'ended' } });
  const [second] = await startSetup(db, PKG, { adapters });
  assert.ok(second && second !== first && second !== 'T-1', `${first} ${second}`);
});
