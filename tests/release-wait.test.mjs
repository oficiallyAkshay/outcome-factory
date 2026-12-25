// A tool that updates itself on a machine (config `updaters`): a blocked question of how a version of it reaches that machine is
// no question. The step waits for the next updater pass, which reads the version back and logs a 'release-wait' entry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { createController } from '../src/controller.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { assertValid } from '../src/schema.mjs';
import { releaseAsk, checkReleases, compareVersions, readVersion } from '../src/release-wait.mjs';

const MAKE = { id: 'make', kind: 'agent', index: '/b.md' };
const UPDATERS = [{ tool: 'trash-panda', machine: 'production Mac', version: 'trash-panda --version' }];
const asks = q => { throw Object.assign(new Error('agent blocked'), { kind: 'fatal', blocked: true, question: { choices: [], suggestion: 'Wait for the updater', evidence: ['the release is tagged'], files: [], lost: [], ...q } }); };
const RELEASE_Q = { text: 'How does trash-panda 0.2.1 reach the production Mac?', body: 'The fix needs trash-panda 0.2.1 installed there before the proof can be read.', class: 'release' };

function world(act, rules = { updaters: UPDATERS }) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'local', title: 'Clean the temp folder', job: 'build', intent: 'open' });
  const told = [];
  const adapters = { tracker: local({ db }), agent: { run: async ({ instructions }) => { told.push(instructions.join('\n')); return act(told.length); } } };
  db.startRun({ id: 'r', ticket: 'T-1', job: 'build' });
  const go = () => runJob(db, { run: 'r', runbook: { id: 'build', steps: [MAKE] }, ticket: db.ticket('T-1'), code: {}, waits: {}, adapters, rules });
  return { db, go, told };
}

test('a blocked result for trash-panda 0.2.1 on the production Mac waits for the updater, logs a release-wait entry, and asks nothing', async () => {
  const { db, go, told } = world(n => (n === 1 ? asks(RELEASE_Q) : { status: 'done', result: 'proof read' }));
  const res = await go();
  assert.equal(res.state, 'waiting');
  assert.deepEqual(res.release, { tool: 'trash-panda', machine: 'production Mac', version: '0.2.1' });
  assert.equal(db.openQuestion('T-1'), null, 'no question is posted');
  assert.equal(db.entries('T-1', 'question').length, 0);
  db.moveRun('r', ['running'], 'waiting');

  // The updater has not yet brought it: the pass reads 0.2.0 and the run keeps waiting.
  assert.deepEqual(await checkReleases(db, UPDATERS, { read: async () => '0.2.0' }), []);
  assert.equal(db.entries('T-1', 'release-wait').length, 0);

  // The next pass reads 0.2.1: the entry names tool, machine, wanted and read version, and the step is due.
  const reads = [];
  const done = await checkReleases(db, UPDATERS, { read: async cmd => { reads.push(cmd); return '0.2.1'; } });
  assert.deepEqual(reads, ['trash-panda --version']);
  assert.deepEqual(done, [{ run: 'r', ticket: 'T-1', read: '0.2.1' }]);
  const [entry] = db.entries('T-1', 'release-wait');
  assert.deepEqual(entry.body, { run: 'r', tool: 'trash-panda', machine: 'production Mac', wanted: '0.2.1', read: '0.2.1' });
  assert.ok(db.waitingStep('r').output.retryAt <= db.now());

  // The resumed agent is told the version came, and finishes.
  db.moveRun('r', ['waiting'], 'running');
  const again = await go();
  assert.equal(again.state, 'done');
  assert.match(told[1], /trash-panda 0\.2\.1 is now installed on production Mac/);
  assert.equal(db.openQuestion('T-1'), null);
});

test('a question about a tool not in the list, or with no updaters set, is still asked', async () => {
  for (const rules of [{}, { updaters: [{ tool: 'claude-swap', machine: 'production Mac', version: 'cswap --version' }] }]) {
    const { db, go } = world(() => asks(RELEASE_Q), rules);
    assert.equal((await go()).state, 'waiting');
    assert.match(db.openQuestion('T-1').body.text, /trash-panda/);
  }
});

test('a tool taken off the list ends its wait with no read version', async () => {
  const { db, go } = world(() => asks(RELEASE_Q));
  await go();
  db.moveRun('r', ['running'], 'waiting');
  let read = 0;
  await checkReleases(db, [], { read: async () => { read++; return null; } });
  assert.equal(read, 0);
  assert.equal(db.entries('T-1', 'release-wait')[0].body.read, null);
  assert.equal(db.waitingStep('r').output.release.read, null);
});

test('releaseAsk matches only a question of how a listed version reaches its machine', () => {
  const two = [...UPDATERS, { tool: 'trash-panda', machine: 'dev Mac', version: 'tp --version' }];
  assert.deepEqual(releaseAsk({ text: 'When does trash-panda v0.3.0 get installed on the dev Mac?' }, two), { tool: 'trash-panda', machine: 'dev Mac', version: '0.3.0' });
  assert.equal(releaseAsk({ text: 'How does trash-panda 0.2.1 reach the Mac?' }, two), null, 'two machines and none named');
  assert.deepEqual(releaseAsk({ text: 'How does trash-panda 0.2.1 reach the Mac?' }, UPDATERS)?.machine, 'production Mac', 'one machine: it is that one');
  assert.equal(releaseAsk({ text: 'Which name should trash-panda 0.2.1 use for its log?' }, UPDATERS), null, 'no reach');
  assert.equal(releaseAsk({ text: 'Pay for trash-panda 0.2.1 to reach the production Mac?', class: 'money' }, UPDATERS), null);
  assert.equal(releaseAsk({ text: 'How does trash-panda-pro 0.2.1 reach the production Mac?' }, UPDATERS), null, 'a longer name is another tool');
  assert.equal(releaseAsk({ text: 'How does trash-panda reach the production Mac?' }, UPDATERS), null, 'no version');
});

test('versions compare by number, and a command prints the installed one', async () => {
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('v0.2.1', '0.2.1'), 0);
  assert.equal(compareVersions('0.2.1-rc.1', '0.2.1'), -1);
  assert.equal(await readVersion('printf "trash-panda 0.2.1\\n"'), '0.2.1');
  assert.equal(await readVersion('echo nothing'), null);
  await assert.rejects(readVersion('exit 3'), /exit failed/);
});

test('the config takes an updaters list and refuses a row with no command', () => {
  const base = { adapters: {} };
  assert.doesNotThrow(() => assertValid('config', { ...base, updaters: UPDATERS }));
  assert.throws(() => assertValid('config', { ...base, updaters: [{ tool: 'trash-panda', machine: 'production Mac' }] }));
});

test('the controller holds a release wait past its recheck, and resumes it once the updater pass reads the version', async () => {
  let t = 1000;
  const now = () => ++t;
  const db = open(':memory:', { now });
  let calls = 0;
  const agent = { run: async () => (++calls === 1 ? asks(RELEASE_Q) : { status: 'done', result: 'proof read' }) };
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [MAKE] } },
    adapters: { tracker: local({ db }), agent }, rules: { updaters: UPDATERS }, recheck: 60_000 });
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Clean the temp folder', job: 'build' });
  const turn = async () => { await c.tick(); await c.settle(); };
  await turn();
  assert.equal(db.runsOf('T-1')[0].state, 'waiting');
  t += 3_600_000;
  await turn();
  assert.equal(calls, 1, 'the recheck clock does not start the agent again');
  await checkReleases(db, UPDATERS, { read: async () => '0.2.1' });
  await turn();
  assert.equal(calls, 2);
  assert.equal(db.runsOf('T-1')[0].state, 'done');
  assert.equal(db.openQuestion('T-1'), null);
});

test('a version read the server refuses is tried once more, then the wait stops with its cause and is not read again', async () => {
  const { db, go } = world(() => asks(RELEASE_Q));
  await go();
  db.moveRun('r', ['running'], 'waiting');
  let reads = 0;
  const refuse = async () => { reads++; throw Object.assign(new Error('tp failed with HTTP 403: forbidden'), { status: 403 }); };
  assert.deepEqual(await checkReleases(db, UPDATERS, { read: refuse }), []);
  assert.equal(reads, 2, 'tried once more');
  assert.match(db.alarms().find(a => a.key === 'release-read:r').text, /refused twice.*HTTP 403/);
  assert.match(db.waitingStep('r').output.release.refused, /HTTP 403/);
  await checkReleases(db, UPDATERS, { read: refuse });
  assert.equal(reads, 2, 'a stopped wait is not read again');
});

test('a short fault of the read leaves the wait to the next pass, and a good read clears the alarm', async () => {
  const { db, go } = world(() => asks(RELEASE_Q));
  await go();
  db.moveRun('r', ['running'], 'waiting');
  let reads = 0;
  await checkReleases(db, UPDATERS, { read: async () => { reads++; throw Object.assign(new Error('tp failed with HTTP 503'), { status: 503 }); } });
  assert.equal(reads, 1, 'no second try for a short fault');
  assert.equal(db.waitingStep('r').output.release.refused, undefined);
  await checkReleases(db, UPDATERS, { read: async () => '0.2.1' });
  assert.equal(db.entries('T-1', 'release-wait').length, 1);
});

test('readVersion rejects with the HTTP status its failed command printed', async () => {
  await assert.rejects(readVersion('echo "HTTP 403 forbidden" >&2; exit 1'), e => e.status === 403 && /HTTP 403/.test(e.message));
  assert.equal(await readVersion('echo tp 1.2.3'), '1.2.3');
});
