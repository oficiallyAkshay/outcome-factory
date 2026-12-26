// A repository replaced under the same name restarts its pull request numbers. Live, 2026-12-23: a finished second fix kept the number
// of the old repository, so no pull request opened for it and its ticket waited for log that only that fix could change (OSS-4364).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { foreignPr } from '../src/pr-home.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { LOOK } from '../src/look-again.mjs';

const SHIPS = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' },
  { id: 'land', kind: 'agent', index: '/b.md', session: 'make', when: 'github.unlanded' },
  { id: 'landed', kind: 'wait', until: 'github.pr.merged', onConflict: 'land' }] };
const DAY = 86_400_000;

function world({ madeAt, agent = async () => ({ status: 'done', result: 'fixed. Tests: 1/1.' }), changed = null }) {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'R-1', source: 'local', title: 'Fix the janitor', body: '## Done when\n- It is fixed', job: 'build', intent: 'open', repo: 'app' });
  const s = { db, opened: [], add: ms => (t += ms) };
  // The new repository holds no pull request until the agent opens one and merges it.
  const hub = { created: async () => madeAt(), changed: changed ?? (async () => !s.opened.length), findPr: async () => null,
    branchFacts: async () => ({ tip: null, prs: s.opened.map(number => ({ number, state: 'MERGED', head: 'h' })) }),
    pr: async () => ({ state: 'merged', checks: { pending: [], failing: [], cancelled: [] }, branch: null, head: 'h' }) };
  const run = async call => { if (call.step.id === 'land') s.opened.push(3); return agent(call); };
  const adapters = { tracker: local({ db }), githubFor: () => hub, agent: { run } };
  const { code, waits } = builtins(adapters);
  db.startRun({ id: 'R-1#1', ticket: 'R-1', job: 'build' });
  s.go = async () => {
    let r;
    do r = await runJob(db, { run: 'R-1#1', runbook: SHIPS, ticket: db.ticket('R-1'), code, waits, adapters }); while (r.redo);
    return r;
  };
  s.hub = hub;
  return s;
}

test('a number stored before GitHub made the repository is foreign; one stored after is not', async () => {
  const s = world({ madeAt: () => 1_000_000_000_000 + DAY });
  s.db.setPr('R-1#1', 7);
  assert.equal(await foreignPr(s.db, s.hub, 'R-1#1'), true);
  s.add(2 * DAY);
  s.db.setPr('R-1#1', null); s.db.setPr('R-1#1', 8); s.db.meta('prat:R-1#1', s.db.now());
  assert.equal(await foreignPr(s.db, s.hub, 'R-1#1'), false);
  assert.equal(await foreignPr(s.db, { created: async () => { throw new Error('x'); } }, 'R-1#1'), false, 'a failed read judges nothing');
});

test('a finished fix with the number of a replaced repository gets a pull request in the new one', async () => {
  const s = world({ madeAt: () => 1_000_000_000_000 + DAY });
  s.db.setPr('R-1#1', 7);
  for (const id of ['make', 'land']) s.db.setStep('R-1#1', `build/${id}`, 'done', { status: 'done', result: 'old' });
  const res = await s.go();
  assert.equal(res.state, 'done');
  assert.equal(s.opened.length, 1, 'the pull request opened');
  assert.equal(s.db.pr('R-1#1'), 3, 'the stored number is the new one');
  assert.equal(s.db.meta('prforeign:R-1#1'), '7');
  assert.match(s.db.entries('R-1', 'note').map(n => n.body.text).join('\n'), /earlier repository of the same name/);
});

test('a number from the same repository is kept and no step runs again', async () => {
  const s = world({ madeAt: () => 1_000_000_000_000 - DAY });
  s.db.setPr('R-1#1', 7);
  for (const id of ['make', 'land']) s.db.setStep('R-1#1', `build/${id}`, 'done', { status: 'done', result: 'old' });
  await s.go();
  assert.equal(s.opened.length, 0);
  assert.equal(s.db.pr('R-1#1'), 7);
});

const lookWait = () => { throw Object.assign(new Error('agent waiting'), { kind: 'fatal', waiting: { on: [], condition: LOOK, lookIn: 20, reason: 'the job moves once this merges', watches: { type: 'process', pid: process.pid } } }); };

test('a wait that cannot come after a merge, with work on the branch, says why on the ticket', async () => {
  const s = world({ madeAt: () => 0, agent: lookWait });
  const only = { id: 'build', steps: [SHIPS.steps[0]] }; // no push step follows
  const { code, waits } = builtins({ tracker: local({ db: s.db }), githubFor: () => s.hub });
  const res = await runJob(s.db, { run: 'R-1#1', runbook: only, ticket: s.db.ticket('R-1'), code, waits, adapters: { tracker: local({ db: s.db }), githubFor: () => s.hub, agent: { run: lookWait } } });
  assert.equal(res.state, 'waiting');
});
