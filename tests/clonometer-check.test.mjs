// A public repository with no counter, no badge or a failed counter run raises one alarm line (src/clonometer-check.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { github, rateGuard } from '../adapters/github.mjs';
import { judge, watchClonometer, alarmKey, CLONOMETER_ACTION, BADGE_FILE } from '../src/clonometer-check.mjs';

const pub = over => ({ visibility: 'public', fork: false, archived: false, workflows: [{ path: '.github/workflows/c.yml', conclusion: 'success' }], readme: `![n](x/${BADGE_FILE})`, ...over });

test('a public repository with the counter, the badge and a good run is clean', () => assert.equal(judge(pub()), null));

test('no workflow that runs the counter is a fault', () => assert.match(judge(pub({ workflows: [] })), /no workflow runs the counter/));
test('a counter with no finished run is a fault', () => assert.match(judge(pub({ workflows: [{ path: 'a', conclusion: null }] })), /no finished run/));
test('a counter whose last finished run failed is a fault', () => assert.match(judge(pub({ workflows: [{ path: 'a', conclusion: 'failure' }] })), /failed/));
test('a README with no reference to the badge file is a fault', () => assert.match(judge(pub({ readme: 'hello' })), /README/));
test('both faults are named in one line', () => assert.match(judge(pub({ workflows: [], readme: '' })), /no workflow.*README/));
test('private, fork and archived repositories are not asked', () => {
  for (const o of [{ visibility: 'private' }, { fork: true }, { archived: true }]) assert.equal(judge(pub({ ...o, workflows: [], readme: '' })), null);
});

test('one alarm line for each faulty repository, cleared once it is fixed, unread repositories left as they were', async () => {
  const db = open(':memory:');
  let facts = pub({ workflows: [] }), fail = false;
  const hub = { slug: 'o/R', counterFacts: async () => { if (fail) throw new Error('boom'); return facts; } };
  assert.deepEqual(await watchClonometer(db, [hub]), ['o/R']);
  assert.equal(db.alarmed(alarmKey('o/R')).count, 1);
  assert.equal(db.alarms().length, 1);
  await watchClonometer(db, [hub]);
  assert.equal(db.alarms().length, 1, 'still one line');
  fail = true;
  await watchClonometer(db, [hub]);
  assert.equal(db.alarmed(alarmKey('o/R')).count > 0, true, 'a failed read keeps the line');
  fail = false; facts = pub();
  assert.deepEqual(await watchClonometer(db, [hub]), []);
  assert.equal(db.alarms().length, 0);
});

// The adapter read, on a replayed GitHub: the shape the contents, runs and readme endpoints answer.
test('counterFacts reads the workflows that run the counter, their last run and the README', async () => {
  const b64 = s => Buffer.from(s).toString('base64');
  const answers = {
    'repos/o/r': { private: false, fork: false, archived: false, default_branch: 'main' },
    'repos/o/r/contents/.github/workflows?ref=main': [{ name: 'c.yml', path: '.github/workflows/c.yml' }, { name: 'ci.yml', path: '.github/workflows/ci.yml' }],
    'repos/o/r/contents/.github/workflows/c.yml?ref=main': { content: b64(`- uses: ${CLONOMETER_ACTION}@abc`) },
    'repos/o/r/contents/.github/workflows/ci.yml?ref=main': { content: b64('- uses: actions/checkout@abc') },
    'repos/o/r/actions/workflows/c.yml/runs?status=completed&per_page=1': { workflow_runs: [{ conclusion: 'failure' }] },
    'repos/o/r/readme?ref=main': { content: b64(`see ${BADGE_FILE}`) },
  };
  const run = async (cmd, args) => { const k = args[1]; if (!(k in answers)) { const e = new Error('HTTP 404: Not Found'); throw e; } return JSON.stringify(answers[k]); };
  const g = github({ repo: 'o/r', run, guard: rateGuard() });
  const f = await g.counterFacts();
  assert.deepEqual(f.workflows, [{ path: '.github/workflows/c.yml', conclusion: 'failure' }]);
  assert.match(f.readme, /badges\/clones\.json/);
  assert.match(judge(f), /failed/);
  delete answers['repos/o/r/contents/.github/workflows?ref=main'];
  const none = await g.counterFacts();
  assert.deepEqual(none.workflows, []);
  answers['repos/o/r'].private = true;
  assert.deepEqual(await g.counterFacts(), { visibility: 'private', fork: false, archived: false, workflows: [], readme: '' });
});
