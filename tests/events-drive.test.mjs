import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { fromGithub } from '../src/intake.mjs';

const clock = () => { let t = 1000; const f = () => ++t; f.jump = ms => (t += ms); return f; };
const T = (id, o = {}) => ({ id, source: 'test', job: 'ship', outcome: id, ...o });

function waitingBoard({ recheck } = {}) {
  const now = clock();
  const db = open(':memory:', { now });
  let merged = false, checks = 0;
  const waits = { merged: Object.assign(() => { checks++; return merged; }, { wake: ['pr.merged'] }) };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'merge', kind: 'wait', until: 'merged' }] } };
  const c = createController(db, { lanes: [{ id: 'main' }], slots: 2, runbooks, waits, ...(recheck !== undefined && { recheck }) });
  db.upsertTicket(T('A-1'));
  db.upsertTicket(T('B-1'));
  return { db, c, now, checks: () => checks, merge: () => { merged = true; } };
}
const turn = async c => { await c.tick(); await c.settle(); };

test('a waiting run wakes only on the event its wait names', async () => {
  const { db, c, checks, merge } = waitingBoard();
  await turn(c);
  assert.equal(checks(), 2, 'each run checks its wait once');
  assert.deepEqual(db.runs(`state='waiting'`).map(r => r.ticket).sort(), ['A-1', 'B-1']);
  await turn(c); await turn(c);
  assert.equal(checks(), 2, 'a tick with no event relaunches no waiting run');
  db.addEvent({ key: 'c1', source: 'github', type: 'check.finished', ticket: 'A-1', payload: {} });
  await turn(c);
  assert.equal(checks(), 2, 'an event the wait does not name wakes nothing');
  merge();
  db.addEvent({ key: 'm1', source: 'github', type: 'pr.merged', ticket: 'A-1', payload: {} });
  await turn(c);
  assert.equal(checks(), 3, 'only the run whose event arrived is checked');
  assert.equal(db.runs(`ticket='A-1'`)[0].state, 'done');
  assert.equal(db.runs(`ticket='B-1'`)[0].state, 'waiting');
});

test('a wait no event woke is checked again after the slow fallback', async () => {
  const { c, now, checks } = waitingBoard({ recheck: 60_000 });
  await turn(c);
  await turn(c);
  assert.equal(checks(), 2);
  now.jump(60_000);
  await turn(c);
  assert.equal(checks(), 4);
});

test('the GitHub waits name the events that wake them', () => {
  const { waits } = builtins({});
  assert.deepEqual(waits['github.pr.merged'].wake, ['pr.merged', 'check.finished']);
  assert.deepEqual(waits['github.checks.green'].wake, ['check.finished']);
});

test('a GitHub event finds its ticket in a branch named by ticket', () => {
  const pr = (ref, title = 'Build it') => ({ action: 'closed', repository: { full_name: 'acme/app' },
    pull_request: { merged: true, number: 3, head: { ref }, title } });
  assert.equal(fromGithub('pull_request', pr('of/goal-7')).ticket, 'goal-7');
  assert.equal(fromGithub('pull_request', pr('work/ENG-12'), { prefix: 'work/' }).ticket, 'ENG-12');
  assert.equal(fromGithub('pull_request', pr('of/run-171', 'no id here'), { prefix: 'of/' }).ticket, 'run-171');
  assert.equal(fromGithub('pull_request', pr('eng-12-fix-login')).ticket, 'ENG-12');
});
