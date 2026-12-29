// A build that needs npm setup asks once, with typed fields, when its release is ready. The packages, repositories and
// workflow files in this test are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { npmFaults, npmCard, startSetup, advance, finished, TWO_DAYS } from '../src/npm-setup.mjs';
import { npmRead } from '../adapters/npm.mjs';

const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
const rules = { classes: ['accounts', 'other'], cards: { npm: true } };
const off = { classes: ['accounts', 'other'], cards: { npm: false } };
const FIELDS = { package: 'acme-widgets', repo: 'acme/widgets', workflow: 'release.yml', environment: '' };
const FILES = { '.github/workflows/release.yml': 'name: release', 'package.json': JSON.stringify({ name: 'acme-widgets' }) };
const asked = (npm = FIELDS) => Object.assign(new Error('agent blocked'), { kind: 'fatal', blocked: true, question: { text: 'Can the release publish to npm?', choices: [], suggestion: 'Ask', evidence: ['the release checks passed'], files: [], lost: [], ...(npm === undefined ? {} : { npm }) } });

function board(ids = ['T-1']) {
  const db = open(':memory:');
  for (const id of ids) {
    db.upsertTicket({ id, source: 'local', title: `Release ${id}`, job: 'build', repo: 'widgets' });
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', runbook: bundleOf({ build }, 'build') }));
  }
  return db;
}
const world = ({ files = FILES, slug = 'acme/widgets', registry = async () => ({ found: false }) } = {}) => ({
  githubFor: () => ({ slug, fileText: async p => files[p] ?? null }),
  npm: { registry: (...a) => registry(...a) },
});
const go = (db, id, error, extra = world(), r = rules) => executeRun(db, `${id}#1`, { runbooks: { build }, rules: r, adapters: { tracker: local({ db }), agent: { run: async () => { throw error; } }, ...extra } });
const told = (db, id, re) => db.entries(id, 'instruction').some(x => re.test(x.body.text));

test('a question with the typed npm fields becomes the one card text', async () => {
  const db = board();
  const r = await go(db, 'T-1', asked());
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  const q = db.openQuestion('T-1');
  assert.equal(q.body.text, 'Set up npm publishing for acme-widgets?');
  assert.deepEqual(q.body.choices.map(c => c.label), ['Set up npm', 'Not now']);
  assert.match(q.body.body, /Repository: acme\/widgets\nWorkflow: release\.yml\nEnvironment: none/);
  assert.deepEqual(q.body.npm, FIELDS);
  assert.equal(q.body.body, npmCard(FIELDS).body, 'the text is made by the engine from the fields');
});

test('a question with a missing field goes back to the build with the field named', async () => {
  const db = board();
  for (const field of ['package', 'repo', 'workflow']) {
    assert.ok(npmFaults({ ...FIELDS, [field]: '' }).some(f => f.includes(`npm.${field}`)));
  }
  assert.equal(npmFaults({ ...FIELDS, environment: '' }).length, 0, 'the environment may be empty');
  const r = await go(db, 'T-1', asked({ package: 'acme-widgets', repo: 'acme/widgets' }));
  assert.equal(db.openQuestion('T-1'), null, 'no card');
  assert.ok(told(db, 'T-1', /"npm\.workflow" is missing/), JSON.stringify(r));
});

test('a package with a finished setup raises no card, and one that expired does', async () => {
  const db = board(['T-1', 'T-2']);
  db.addEntry({ ticket: 'T-1', kind: 'npm-setup', key: 'npm-setup:record:acme-widgets:1', body: { package: 'acme-widgets', via: 'card', state: 'set-up', startedAt: db.now(), setUpAt: db.now() } });
  assert.ok(finished(db, 'acme-widgets', db.now()));
  await go(db, 'T-1', asked());
  assert.equal(db.openQuestion('T-1'), null);
  assert.ok(told(db, 'T-1', /npm setup of acme-widgets is finished/));
  assert.equal(finished(db, 'acme-widgets', db.now() + TWO_DAYS + 1), false, 'a set-up record older than 2 days has expired');
  const still = board();
  still.addEntry({ ticket: 'T-1', kind: 'npm-setup', key: 'npm-setup:record:acme-widgets:1', body: { package: 'acme-widgets', via: 'card', state: 'published', version: '1.0.0' } });
  assert.ok(finished(still, 'acme-widgets', still.now() + 10 * TWO_DAYS), 'a published record stays finished');
});

test('a package whose latest version a trusted publisher of the same repository published is set up with no record', async () => {
  const db = board();
  const trusted = world({ registry: async () => ({ found: true, latest: { version: '2.0.0', publishedBy: 'trusted-publisher', repository: 'acme/widgets' } }) });
  await go(db, 'T-1', asked(), trusted);
  assert.equal(db.openQuestion('T-1'), null);
  assert.ok(told(db, 'T-1', /published by a trusted publisher/));
  const other = board();
  await go(other, 'T-1', asked(), world({ registry: async () => ({ found: true, latest: { version: '2.0.0', publishedBy: 'trusted-publisher', repository: 'else/widgets' } }) }));
  assert.ok(other.openQuestion('T-1'), 'another repository raises the card');
});

test('two tickets that need the same package share one card', async () => {
  const db = board(['T-1', 'T-2']);
  await go(db, 'T-1', asked());
  const r = await go(db, 'T-2', asked());
  assert.equal(r.state, 'waiting');
  assert.deepEqual(r.joins, { ticket: 'T-1', round: 1 });
  assert.equal(db.entries('T-2', 'question').length, 0);
  assert.equal(db.entries('T-1', 'question').length, 1);
});

test('after Not now a later ticket for the same package raises no card and files nothing, and starting the setup clears it', async () => {
  const db = board(['T-1', 'T-2']);
  await go(db, 'T-1', asked());
  assert.ok(answer(db, 'T-1', { round: 1, choice: 'Not now' }));
  assert.ok(told(db, 'T-1', /npm setup for acme-widgets is put off by the owner/));
  db.moveRun('T-1#1', ['waiting'], 'running');
  const ends = { run: async () => ({ status: 'done', result: 'npm setup is put off by the owner', leftOut: [] }) };
  assert.equal((await executeRun(db, 'T-1#1', { runbooks: { build }, rules, adapters: { tracker: local({ db }), agent: ends } })).state, 'done');
  const before = db.tickets().length;
  await go(db, 'T-2', asked());
  assert.equal(db.openQuestion('T-2'), null, 'no card');
  assert.ok(told(db, 'T-2', /put off by the owner/));
  assert.ok(db.entries('T-2', 'note').some(n => /put off by the owner/.test(n.body.text)), 'the note records it');
  assert.equal(db.tickets().length, before, 'no ticket is filed');
  // Set up npm on the quiet row: cleared, and the ticket that ended opens again.
  assert.equal(db.ticket('T-1').intent, 'held', 'work the owner put off is parked');
  assert.notEqual(db.ticket('T-1').stage, 'done');
  const opened = await startSetup(db, 'acme-widgets');
  assert.deepEqual(opened, ['T-1', 'T-2'], 'the run of T-2 has not ended: it gets the order too');
  assert.equal(db.ticket('T-1').intent, 'open', 'the park is lifted');
  assert.equal(db.ticket('T-1').stage, 'ready');
  assert.ok(told(db, 'T-1', /started the npm setup for acme-widgets/), 'its release runs after the setup');
  advance(db, 'acme-widgets', 'set-up');
  await go(db, 'T-2', asked());
  assert.equal(db.openQuestion('T-2'), null, 'no card for a setup that runs or is done');
});

test('a registry read that fails is not taken as a missing package', async () => {
  const db = board();
  const r = await go(db, 'T-1', asked(), world({ registry: async () => { throw new Error('the npm registry answered 503'); } }));
  assert.equal(r.state, 'waiting');
  assert.equal(db.openQuestion('T-1'), null, 'no card');
  assert.ok(r.retryAt > db.now(), 'it is read again');
  assert.ok(db.entries('T-1', 'note').some(n => /unread/.test(n.body.text)));
  const calls = [];
  const reader = npmRead({ fetchFn: async url => { calls.push(url); return { status: 503, ok: false }; } });
  await assert.rejects(() => reader.registry('acme-widgets'), /503/);
  assert.deepEqual((await npmRead({ fetchFn: async () => ({ status: 404, ok: false }) }).registry('acme-widgets')), { found: false });
});

test('a repository that is not the ticket\'s own, a missing workflow file and a package name that does not match each go back with the reason', async () => {
  const cases = [
    [{ ...FIELDS, repo: 'acme/other' }, world(), /acme\/other is not this ticket's own/],
    [FIELDS, world({ files: { 'package.json': FILES['package.json'] } }), /workflow file \.github\/workflows\/release\.yml is not on the default branch/],
    [{ ...FIELDS, package: 'acme-gadgets' }, world(), /names "acme-widgets", not "acme-gadgets"/],
  ];
  for (const [npm, extra, why] of cases) {
    const db = board();
    await go(db, 'T-1', asked(npm), extra);
    assert.equal(db.openQuestion('T-1'), null, 'no card');
    assert.ok(told(db, 'T-1', why), `${why}: ${JSON.stringify(db.entries('T-1', 'instruction').map(x => x.body.text))}`);
  }
});

test('with cards.npm off a question about npm is raised, stored and shown as before, with no check', async () => {
  const db = board(['T-1']);
  await go(db, 'T-1', asked({ ...FIELDS, repo: 'other/place' }), world(), off);
  const q = db.openQuestion('T-1');
  assert.ok(q, 'the card is raised');
  assert.equal(q.body.text, 'Can the release publish to npm?', 'the build\'s own words');
  assert.equal(q.body.npm, undefined, 'no typed fields are kept');
});

const plain = (over = {}) => Object.assign(new Error('agent blocked'), { kind: 'fatal', blocked: true, question: { text: 'Run npm trust for acme-widgets so the release can publish?', body: 'Add a trusted publisher on npm.', choices: [], suggestion: 'Ask', evidence: ['checks passed'], files: [], lost: [], ...over } });

test('an npm setup question with no typed fields goes back once, then fails as a shape fault', async () => {
  const db = board();
  const r = await go(db, 'T-1', plain());
  assert.equal(db.openQuestion('T-1'), null, 'no plain question is raised');
  assert.ok(told(db, 'T-1', /"npm" is missing/), JSON.stringify(r));
  const again = await go(db, 'T-1', plain());
  assert.equal(again.state, 'lost', JSON.stringify(again));
  assert.equal(db.openQuestion('T-1'), null);
});

test('a plain question about something else, or any question while cards.npm is off, is raised as before', async () => {
  const db = board();
  await go(db, 'T-1', plain({ text: 'Which colour is the button?', body: 'Blue or green.' }));
  assert.ok(db.openQuestion('T-1'));
  const offDb = board();
  await go(offDb, 'T-1', plain(), world(), off);
  assert.ok(offDb.openQuestion('T-1'));
});

test('the setup commands in the choices or commands also count as an npm setup question', async () => {
  const db = board();
  await go(db, 'T-1', plain({ text: 'Can you help?', body: '', commands: ['npm publish --access public'] }));
  assert.equal(db.openQuestion('T-1'), null);
});

test('a question that says "npm": false is raised as asked, with no npm check and no field kept', async () => {
  const db = board();
  const r = await go(db, 'T-1', plain({ text: 'May I rename the old repo?', body: 'The npm trusted publisher must be re-pointed.', choices: ['Yes', 'No'], npm: false }));
  const q = db.openQuestion('T-1');
  assert.ok(q, JSON.stringify(r) + JSON.stringify(db.entries('T-1', 'instruction')));
  assert.equal(JSON.stringify(q).includes('"npm"'), false, 'the field is dropped');
});

test('a config with no cards setting treats the npm card as on', async () => {
  const db = board();
  await go(db, 'T-1', plain(), world(), { classes: ['accounts', 'other'] });
  assert.equal(db.openQuestion('T-1'), null, 'the untyped npm question goes back, so the card is on');
});
