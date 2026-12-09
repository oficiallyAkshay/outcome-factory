import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { createController } from '../src/controller.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { local } from '../adapters/tracker/local.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'push', kind: 'code', run: 'github.push', onFail: 'make' }] };
const FINDINGS = [{ key: 'slow-job', title: 'One job is slow', problem: 'It takes ten minutes.' }];

function build(out, { repo, changed = false } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'ABC-1', source: 'test', title: 'Send the audit', job: 'build', intent: 'open', ...(repo ? { repo } : {}) });
  db.startRun({ id: 'ABC-1#1', ticket: 'ABC-1', job: 'build' });
  const pushed = [];
  const hub = { changed: async () => changed, push: async () => pushed.push(1) };
  const adapters = { agent: { run: async () => out }, tracker: local({ db }), githubFor: t => { if (!t.repo) throw new Error(`ticket ${t.id} has no known repo (none)`); return hub; } };
  const go = () => runJob(db, { run: 'ABC-1#1', runbook: BUILD, ticket: db.ticket('ABC-1'), adapters, code: builtins(adapters).code });
  return { db, go, pushed };
}

for (const repo of [undefined, 'app']) test(`a build that changed nothing puts its findings to the owner and pushes nothing (${repo ? 'with' : 'without'} a repository)`, async () => {
  const { db, go, pushed } = build({ status: 'done', result: 'Read only.', findings: FINDINGS }, { repo });
  const res = await go();
  assert.equal(res.state, 'waiting', res.error);
  assert.equal(db.openQuestion('ABC-1')?.body.picks.length, 1);
  assert.equal(pushed.length, 0);
});

test('a build with no repository and an empty findings list ends with no push', async () => {
  const { go } = build({ status: 'done', result: 'No findings.', findings: [] });
  const res = await go();
  assert.equal(res.state, 'done', res.error);
});

test('a build that changed the branch is pushed, whatever findings it names', async () => {
  const { db, go, pushed } = build({ status: 'done', result: 'Built.', findings: FINDINGS }, { repo: 'app', changed: true });
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(db.openQuestion('ABC-1'), null);
  assert.equal(pushed.length, 1);
});

test('a run sent back to its agent on a ticket with no job raises an alarm and does not read as running', async () => {
  const db = open(':memory:');
  const lanes = [{ id: 'one', catchAll: true, slots: 2 }];
  db.upsertTicket({ id: 'ABC-1', source: 'test', title: 'Send the audit', job: 'build', intent: 'open' });
  db.startRun({ id: 'ABC-1#1', ticket: 'ABC-1', job: 'build' });
  db.setStep('ABC-1#1', 'build/make', 'redo');
  db.moveRun('ABC-1#1', ['running'], 'waiting');
  db.upsertTicket({ id: 'ABC-1', source: 'test', job: null });
  const c = createController(db, { lanes, slots: 2, disk: () => 2 ** 40 });
  await c.tick();
  await c.tick();
  const alarms = db.alarms('ABC-1');
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /no job is set/);
  assert.equal(alarms[0].count, 1);
  assert.equal(explainer(db, layoutOf(lanes, 2))(db.ticket('ABC-1')), 'not running: no job is set');
  db.moveRun('ABC-1#1', ['waiting'], 'cancelled');
  await c.tick();
  assert.equal(db.alarms('ABC-1').length, 0);
});
