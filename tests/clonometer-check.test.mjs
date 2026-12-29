// A public repository with no counter, no badge or a failed counter run raises one alarm line (src/clonometer-check.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { github } from '../adapters/github.mjs';
import { judge, runsCounter, watchClonometer, alarmKey, CLONOMETER_ACTION, BADGE_FILE } from '../src/clonometer-check.mjs';

const pub = over => ({ visibility: 'public', fork: false, archived: false, workflows: [{ path: '.github/workflows/c.yml', conclusion: 'success' }], readme: `![n](x/${BADGE_FILE})`, ...over });

test('a public repository with the counter, the badge and a good run is clean', () => assert.equal(judge(pub()), null));

test('no workflow that runs the counter is a fault', () => assert.match(judge(pub({ workflows: [] })), /no workflow runs the counter/));
test('a counter with no finished run is a fault', () => assert.match(judge(pub({ workflows: [{ path: 'a', conclusion: null }] })), /no finished run/));
test('a counter whose last finished run failed is a fault', () => assert.match(judge(pub({ workflows: [{ path: 'a', conclusion: 'failure' }] })), /failed/));
test('one failed run after a good one is no fault, two in a row are', () => {
  assert.equal(judge(pub({ workflows: [{ path: 'a', conclusion: 'failure', before: 'success' }] })), null);
  assert.match(judge(pub({ workflows: [{ path: 'a', conclusion: 'failure', before: 'failure' }] })), /failed/);
  assert.match(judge(pub({ workflows: [{ path: 'a', conclusion: 'failure', before: null }] })), /failed/);
});
test('a workflow that checks out the action by the owner of its repository runs the counter', () => {
  assert.equal(runsCounter('repository: ${{ github.repository_owner }}/clonometer\n- uses: ./.counter-action'), true);
  assert.equal(runsCounter(`- uses: ${CLONOMETER_ACTION}@abc`), true);
  assert.equal(runsCounter('- uses: actions/checkout@abc'), false);
});
test('a README with no reference to the badge file is a fault', () => assert.match(judge(pub({ readme: 'hello' })), /README/));
test('both faults are named in one line', () => assert.match(judge(pub({ workflows: [], readme: '' })), /no workflow.*README/));
test('private, fork and archived repositories are not asked', () => {
  for (const o of [{ visibility: 'private' }, { fork: true }, { archived: true }]) assert.equal(judge(pub({ ...o, workflows: [], readme: '' })), null);
});

// The kernel's two calls, from a fake of the gh commands: get('user') is `api user`.
const kernelOf = run => ({ get: async path => ({ body: { login: String(await run('gh', ['api', path])).trim() } }), gh: (args, o) => run('gh', args, o) });

test('the repositories come from the GitHub list: an unconfigured one is read, a failed list leaves the alarms, a left one is cleared', async () => {
  const db = open(':memory:');
  let listed = ['o/Conf', 'o/Extra'], listFails = false;
  const calls = [];
  const run = async (cmd, args) => { calls.push([cmd, ...args]); if (args[0] === 'api') return 'o\n'; if (listFails) throw new Error('no'); return JSON.stringify(listed.map(nameWithOwner => ({ nameWithOwner }))); };
  const facts = { 'o/Conf': pub(), 'o/Extra': pub({ workflows: [] }) };
  const hubs = [{ slug: 'o/Conf', counterFacts: async () => facts['o/Conf'] }];
  const made = [];
  const make = slug => { made.push(slug); return { slug, counterFacts: async () => facts[slug] }; };
  assert.deepEqual(await watchClonometer(db, hubs, { kernel: kernelOf(run), make }), ['o/Extra']);
  assert.deepEqual(made, ['o/Extra']);
  assert.deepEqual(calls.find(c => c[1] === 'repo').slice(0, 7), ['gh', 'repo', 'list', 'o', '--visibility', 'public', '--source']);
  assert.equal(db.alarmed(alarmKey('o/Extra')).count, 1);
  await watchClonometer(db, hubs, { kernel: kernelOf(run), make });
  assert.equal(db.alarms().length, 1, 'still one line');
  listFails = true;
  await watchClonometer(db, hubs, { kernel: kernelOf(run), make });
  assert.equal(db.alarms().length, 1, 'a failed list keeps the line');
  listFails = false; facts['o/Extra'] = pub();
  assert.deepEqual(await watchClonometer(db, hubs, { kernel: kernelOf(run), make }), []);
  assert.equal(db.alarms().length, 0);
  facts['o/Extra'] = pub({ workflows: [] });
  await watchClonometer(db, hubs, { kernel: kernelOf(run), make });
  listed = ['o/Conf'];
  await watchClonometer(db, hubs, { kernel: kernelOf(run), make });
  assert.equal(db.alarms().length, 0, 'a repository no longer public is cleared');
});

test('a failed facts read leaves that repository alarm as it was', async () => {
  const db = open(':memory:');
  let fail = false;
  const run = async (cmd, args) => args[0] === 'api' ? 'o' : JSON.stringify([{ nameWithOwner: 'o/R' }]);
  const hubs = [{ slug: 'o/R', counterFacts: async () => { if (fail) throw new Error('boom'); return pub({ workflows: [] }); } }];
  await watchClonometer(db, hubs, { kernel: kernelOf(run) });
  fail = true;
  await watchClonometer(db, hubs, { kernel: kernelOf(run) });
  assert.equal(db.alarmed(alarmKey('o/R')).count > 0, true);
});

test('only the signed-in user is listed: a hub of another account is not, and its old alarm is cleared', async () => {
  const db = open(':memory:');
  db.alarm({ key: alarmKey('x/Foreign'), text: 'x/Foreign: old' });
  const calls = [];
  const run = async (cmd, args) => { calls.push(args); return args[0] === 'api' ? 'o\n' : JSON.stringify([{ nameWithOwner: 'o/Mine' }]); };
  const hubs = [{ slug: 'x/Foreign', counterFacts: async () => pub({ workflows: [] }) }];
  const make = slug => ({ slug, counterFacts: async () => pub() });
  assert.deepEqual(await watchClonometer(db, hubs, { kernel: kernelOf(run), make }), []);
  assert.deepEqual(calls.filter(a => a[0] === 'repo').map(a => a[2]), ['o']);
  assert.equal(db.alarms().length, 0);
});

test('no signed-in user leaves the alarms as they were', async () => {
  const db = open(':memory:');
  db.alarm({ key: alarmKey('o/R'), text: 'o/R: old' });
  assert.deepEqual(await watchClonometer(db, [], { kernel: kernelOf(async () => { throw new Error('no'); }) }), []);
  assert.equal(db.alarms().length, 1);
});

test('a read that gives no signed-in user is unread, so the caller reads again soon', async () => {
  const db = open(':memory:');
  db.alarm({ key: alarmKey('o/R'), text: 'o/R: old' });
  const r = await watchClonometer(db, [], { kernel: kernelOf(async () => '\n') });
  assert.equal(r.unread.length, 1);
  assert.equal(db.alarms().length, 1);
});

// The adapter read, on a replayed GitHub: the shape the contents, runs and readme endpoints answer.
test('counterFacts reads the workflows that run the counter, their last run and the README', async () => {
  const b64 = s => Buffer.from(s).toString('base64');
  const answers = {
    'repos/o/r': { private: false, fork: false, archived: false, default_branch: 'main' },
    'repos/o/r/contents/.github/workflows?ref=main': [{ name: 'c.yml', path: '.github/workflows/c.yml' }, { name: 'ci.yml', path: '.github/workflows/ci.yml' }],
    'repos/o/r/contents/.github/workflows/c.yml?ref=main': { content: b64(`- uses: ${CLONOMETER_ACTION}@abc`) },
    'repos/o/r/contents/.github/workflows/ci.yml?ref=main': { content: b64('- uses: actions/checkout@abc') },
    'repos/o/r/actions/workflows/c.yml/runs?status=completed&per_page=2': { workflow_runs: [{ conclusion: 'failure' }, { conclusion: 'failure' }] },
    'repos/o/r/readme?ref=main': { content: b64(`see ${BADGE_FILE}`) },
  };
  const run = async (cmd, args) => { const k = args[1]; if (!(k in answers)) { const e = new Error('HTTP 404: Not Found'); throw e; } return JSON.stringify(answers[k]); };
  const g = github({ repo: 'o/r', kernel: { gh: args => run('gh', args) } });
  const f = await g.counterFacts();
  assert.deepEqual(f.workflows, [{ path: '.github/workflows/c.yml', conclusion: 'failure', before: 'failure' }]);
  assert.match(f.readme, /badges\/clones\.json/);
  assert.match(judge(f), /failed/);
  delete answers['repos/o/r/contents/.github/workflows?ref=main'];
  const none = await g.counterFacts();
  assert.deepEqual(none.workflows, []);
  answers['repos/o/r'].private = true;
  assert.deepEqual(await github({ repo: 'o/r', kernel: { gh: args => run('gh', args) } }).counterFacts(), { visibility: 'private', fork: false, archived: false, workflows: [], readme: '' });
});

// A workflow that runs the counter beside another job (the footfall step) fails as a whole when the other job fails: the counter's own job decides.
test('a failed run whose counter job succeeded counts as a good counter run', async () => {
  const b64 = s => Buffer.from(s).toString('base64');
  const jobs = [{ name: 'clonometer', conclusion: 'success', steps: [{ name: `Run ${CLONOMETER_ACTION}@abc` }] }, { name: 'footfall', conclusion: 'failure', steps: [{ name: 'Run o/footfall@abc' }] }];
  const answers = {
    'repos/o/r': { private: false, fork: false, archived: false, default_branch: 'main' },
    'repos/o/r/contents/.github/workflows?ref=main': [{ name: 'f.yml', path: '.github/workflows/f.yml' }],
    'repos/o/r/contents/.github/workflows/f.yml?ref=main': { content: b64(`- uses: ${CLONOMETER_ACTION}@abc`) },
    'repos/o/r/actions/workflows/f.yml/runs?status=completed&per_page=2': { workflow_runs: [{ id: 2, conclusion: 'failure' }, { id: 1, conclusion: 'failure' }] },
    'repos/o/r/actions/runs/2/jobs?per_page=100': { jobs },
    'repos/o/r/actions/runs/1/jobs?per_page=100': { jobs },
    'repos/o/r/readme?ref=main': { content: b64(`see ${BADGE_FILE}`) },
  };
  const run = async (cmd, args) => { const k = args[1]; if (!(k in answers)) throw new Error('HTTP 404: Not Found'); return JSON.stringify(answers[k]); };
  const f = await github({ repo: 'o/r', kernel: { gh: args => run('gh', args) } }).counterFacts();
  assert.deepEqual(f.workflows, [{ path: '.github/workflows/f.yml', conclusion: 'success', before: 'success' }]);
  assert.equal(judge(f), null);
  jobs[0].conclusion = 'failure';
  const bad = await github({ repo: 'o/r', kernel: { gh: args => run('gh', args) } }).counterFacts();
  assert.match(judge(bad), /failed/);
});

// The organizations the user owns are listed too; one the user is only a member of is not.
const withOrgs = (lists, orgs) => ({
  get: async path => ({ body: path === 'user' ? { login: 'o' } : orgs() }),
  gh: async args => JSON.stringify((lists[args[2]] ?? []).map(nameWithOwner => ({ nameWithOwner }))),
});

test('a public repository of an organization the user owns is read, one of another organization is not', async () => {
  const db = open(':memory:');
  const kernel = withOrgs({ o: ['o/Mine'], own: ['own/Moved'], other: ['other/X'] }, () => [{ role: 'admin', organization: { login: 'own' } }, { role: 'member', organization: { login: 'other' } }]);
  const make = slug => ({ slug, counterFacts: async () => pub({ workflows: [] }) });
  assert.deepEqual(await watchClonometer(db, [], { kernel, make }), ['o/Mine', 'own/Moved']);
});

test('organizations that cannot be read leave their alarms, and the user\'s own repositories are still read', async () => {
  const db = open(':memory:');
  db.alarm({ key: alarmKey('own/Moved'), text: 'own/Moved: old' });
  const kernel = withOrgs({ o: ['o/Mine'] }, () => { throw new Error('403'); });
  const make = slug => ({ slug, counterFacts: async () => pub({ workflows: [] }) });
  assert.deepEqual(await watchClonometer(db, [], { kernel, make }), ['o/Mine']);
  assert.equal(db.alarmed(alarmKey('own/Moved')).count, 1);
});

test('a facts read or a list that fails is reported as unread, so the caller reads again soon; alarms stand', async () => {
  const db = open(':memory:');
  let fails = true, listFails = false;
  const run = async (cmd, args) => { if (args[0] === 'api') return 'o\n'; if (listFails) throw new Error('GitHub API rate limit low'); return JSON.stringify([{ nameWithOwner: 'o/A' }]); };
  const make = slug => ({ slug, counterFacts: async () => { if (fails) throw new Error('GitHub API rate limit low'); return pub({ workflows: [] }); } });
  const r = await watchClonometer(db, [], { kernel: kernelOf(run), make });
  assert.deepEqual([...r], []);
  assert.equal(r.unread.length, 1);
  assert.match(r.unread[0], /^o\/A: .*rate limit/);
  assert.equal(db.alarms().length, 0);
  fails = false;
  assert.equal((await watchClonometer(db, [], { kernel: kernelOf(run), make })).unread.length, 0);
  listFails = true;
  assert.equal((await watchClonometer(db, [], { kernel: kernelOf(run), make })).unread.length, 1);
});

test('a counter added in the last seven hours has had no turn to run, so no finished run is no fault yet', () => {
  const now = Date.parse('2026-12-27T22:00:00Z');
  const w = since => pub({ workflows: [{ path: 'a', conclusion: null, since }] });
  assert.equal(judge(w('2026-12-27T20:00:00Z'), now), null);
  assert.match(judge(w('2026-12-27T10:00:00Z'), now), /no finished run/);
  assert.match(judge(w(null), now), /no finished run/);
});
test('counterFacts gives the commit time of a workflow file that has no finished run', async () => {
  const b64 = s => Buffer.from(s).toString('base64');
  const answers = {
    'repos/o/r': { private: false, fork: false, archived: false, default_branch: 'main' },
    'repos/o/r/contents/.github/workflows?ref=main': [{ name: 'c.yml', path: '.github/workflows/c.yml' }],
    'repos/o/r/contents/.github/workflows/c.yml?ref=main': { content: b64(`- uses: ${CLONOMETER_ACTION}@abc`) },
    'repos/o/r/actions/workflows/c.yml/runs?status=completed&per_page=2': { workflow_runs: [] },
    'repos/o/r/commits?path=.github%2Fworkflows%2Fc.yml&sha=main&per_page=1': [{ commit: { committer: { date: '2026-12-27T21:00:00Z' } } }],
    'repos/o/r/readme?ref=main': { content: b64(BADGE_FILE) },
  };
  const run = async (_c, args) => { if (!(args[1] in answers)) throw new Error('HTTP 404: Not Found'); return JSON.stringify(answers[args[1]]); };
  const f = await github({ repo: 'o/r', kernel: { gh: args => run('gh', args) } }).counterFacts();
  assert.deepEqual(f.workflows, [{ path: '.github/workflows/c.yml', conclusion: null, before: null, since: '2026-12-27T21:00:00Z' }]);
});

test('a failed counter in a repository with no token secret is the owner\'s alarm, naming the secret', async () => {
  const db = open(':memory:');
  const failed = { workflows: [{ path: 'c.yml', conclusion: 'failure', before: null }] };
  assert.match(judge(pub({ ...failed, tokenMissing: true })), /no TRAFFIC_TOKEN secret/);
  const run = async (cmd, args) => (args[0] === 'api' ? 'o\n' : JSON.stringify([{ nameWithOwner: 'o/New' }]));
  const make = slug => ({ slug, counterFacts: async () => pub({ ...failed, tokenMissing: true }) });
  await watchClonometer(db, [], { kernel: kernelOf(run), make });
  assert.equal(db.alarms().find(a => a.key === alarmKey('o/New')).class, 'owner');
});
