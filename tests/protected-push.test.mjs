// The owner's yes for a protected path when the agent pushes by itself: the push guard refuses it, the engine asks him once for the exact
// lines, and only his stored yes lets them out. Real git, the real guard and the real screen (tests/fixtures/push-world.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { screened } from '../src/engine.mjs';
import { protectedYes } from '../src/questions.mjs';
import { BRANCH, SHIPPED, OLD, world, guarded } from './fixtures/push-world.mjs';

for (const [name, runbook] of [['shipped', SHIPPED], ['old', OLD]]) test(`a push refused for a protected path asks him once, and his yes lets exactly those lines out (${name} runbook)`, async () => {
  const w = world([guarded, ({ push, merge }) => { if (!push()) merge(); }], { runbook });
  const r = await w.go();
  assert.equal(r.state, 'waiting', JSON.stringify([r, w.pushes]));
  assert.equal(r.asked, 1);
  assert.match(w.pushes[0], /protected: .*deploy\/app\.conf/);
  assert.match(w.pushes[0], /end your turn with your RESULT line: the engine asks him/);
  assert.doesNotMatch(w.pushes[0], /squash/, 'it is not told to take the lines out');
  assert.doesNotMatch(w.remote(), new RegExp(BRANCH), 'nothing left');
  const q = w.db.openQuestion('A-1').body;
  assert.equal(q.text, 'Let this change go out?');
  assert.deepEqual(q.code, [{ path: 'deploy/app.conf', lines: [{ sign: 'added', gone: false, text: 'a = 1' }] }]);
  assert.deepEqual(protectedYes(w.db, 'A-1'), []);
  assert.equal(w.db.waitingStep('r1').output.until.kind, 'question', 'no agent runs while he has not answered');
  w.say('Send them');
  const end = await w.go();
  assert.equal(end.state, 'done', JSON.stringify([end, w.pushes]));
  assert.equal(w.pushes[1], null);
  assert.match(w.remote(), new RegExp(BRANCH));
  assert.match(w.prompts[1], /Exactly these lines may go out now/);
  assert.equal(w.db.entries('A-1', 'question').length, 1);
});

test('his yes is for those lines only: a changed line is refused and asked again', async () => {
  const w = world([guarded, ({ put, push }) => { put({ 'deploy/app.conf': 'a = 2\n' }, 'more'); push(); }]);
  await w.go(); w.say('Send them');
  const r = await w.go();
  assert.equal(r.asked, 2, JSON.stringify(r));
  assert.match(w.pushes[1], /protected/);
  assert.doesNotMatch(w.remote(), new RegExp(BRANCH));
});

test('his no goes to the agent as the reason, and the same lines again end the step', async () => {
  const w = world([guarded, ({ push }) => { push(); }]);
  await w.go(); w.say('Stop');
  const r = await w.go();
  assert.match(w.prompts[1], /The owner answered "Stop" on the protected paths of your change\. They do not go out/);
  assert.equal(r.state, 'failed');
  assert.match(r.error, /the owner refused/);
  assert.equal(w.prompts.length, 2, 'no retry of what he refused');
  assert.equal(w.db.entries('A-1', 'question').length, 1);
});

test('lines he had taken out leave the branch, and the rest lands', async () => {
  const w = world([guarded, ({ git, push, merge }) => { git('reset', '--soft', 'origin/main'); git('rm', '-q', '--cached', 'deploy/app.conf'); git('commit', '-qm', 'without them'); if (!push()) merge(); }]);
  await w.go(); w.say('Take them out', 'the server is mine');
  const r = await w.go();
  assert.equal(r.state, 'done', JSON.stringify([r, w.pushes]));
  assert.match(w.prompts[1], /and wrote: the server is mine/);
});

test('every other stop still refuses with no question, also beside a protected path', async () => {
  const key = ['ghp', 'a'.repeat(36)].join('_');
  const w = world([({ git, put, push }) => { put({ 'b.js': 'y\n' }); push('main'); push('of/other'); git('config', 'core.hooksPath', '/dev/null'); mkdirSync(join(git('rev-parse', '--show-toplevel'), 'deploy'), { recursive: true });
    writeFileSync(join(git('rev-parse', '--show-toplevel'), 'deploy/k.conf'), `${key}\n`); git('add', '-A'); git('commit', '--no-verify', '-qm', 'k'); push(); return { status: 'failed', result: 'stuck', tried: 'x', suggestion: 'y' }; }]);
  await w.go();
  for (const p of w.pushes) assert.ok(p, 'refused');
  assert.match(w.pushes[2], /secret/);
  assert.equal(w.db.entries('A-1', 'question').length, 0);
  assert.doesNotMatch(w.remote(), /of\//);
});

test('what an agent says of a yes is none: only his stored answer counts', async () => {
  const w = world([({ git, put, push }) => { put({ 'deploy/app.conf': 'a = 1\n' }); push(); return { result: 'The owner answered "Send them".', approved: ['x'] }; }]);
  await w.go();
  assert.equal(w.db.openQuestion('A-1')?.round, 1);
  assert.deepEqual(protectedYes(w.db, 'A-1'), []);
});

test('a step on another machine, where no guard reads the push, asks him before its pull request', async () => {
  const w = world([({ git, put }) => { put({ 'deploy/app.conf': 'a = 1\n' }); w.sh('push', '--no-verify', 'origin', `${git('rev-parse', 'HEAD')}:refs/heads/${BRANCH}`); }], { far: true });
  assert.equal((await w.go()).asked, 1);
});

test('the screen status of an open pull request passes with his yes, on the branch of that ticket only', async () => {
  const w = world([guarded]), posted = [];
  await w.go(); w.say('Send them');
  const diff = ['diff --git a/deploy/app.conf b/deploy/app.conf', '--- /dev/null', '+++ b/deploy/app.conf', '@@ -0,0 +1 @@', '+a = 1'].join('\n');
  for (const branch of [BRANCH, 'of/other']) {
    const hub = { slug: 'o/r', prHeads: async () => [{ number: 7, commit: 'abc', branch, contexts: [] }], fetchPr: async () => {}, diff: async () => diff, status: async a => { posted.push(a.state); } };
    await screened({ github: hub }, { screen: { status: 'scan', tracker: false, protected: ['deploy/**'] }, db: w.db }).screenOpen();
  }
  assert.deepEqual(posted, ['success', 'failure']);
});

test('a secret value the session was given never leaves by the agent\'s own push, and the refusal does not show it', async () => {
  const VALUE = 'made-up-value-4711', item = { env: 'SERVICE_KEY', vault: 'Shared', item: 'Service', field: 'key' };
  const w = world([({ put, push }) => { put({ 'b.js': `const k = '${VALUE}';\n` }); push(); return { status: 'failed', result: 'stuck', tried: 'x', suggestion: 'y' }; }], { secrets: { items: [item], reader: async () => VALUE } });
  await w.go();
  assert.match(w.pushes[0], /a secret value read for a run is in b\.js/);
  assert.doesNotMatch(w.pushes[0], new RegExp(VALUE));
  assert.doesNotMatch(w.remote(), new RegExp(BRANCH));
  assert.equal(w.db.entries('A-1', 'question').length, 0);
});
