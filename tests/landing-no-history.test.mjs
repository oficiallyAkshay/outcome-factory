// A branch of a repository that was replaced by a new one of the same name shares no history with the new main, so `git diff main...branch`
// says "no merge base" at every look. A run whose record says its pull request merged goes on as landed; any other ends with its own cause.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { landingState } from '../src/landing.mjs';

const noBase = () => Promise.reject(Object.assign(new Error('git diff --name-only refs/remotes/origin/main...HEAD failed: fatal: refs/remotes/origin/main...HEAD: no merge base'), { kind: 'fatal' }));

function world(state = 'merged') {
  const db = open(':memory:');
  db.upsertTicket({ id: 'R-1', source: 'local', title: 'Fix it', job: 'build', repo: 'app' });
  db.startRun({ id: 'R-1#1', ticket: 'R-1', job: 'build' });
  db.setPr('R-1#1', 79);
  const hub = { slug: 'o/app', changed: noBase, findPr: async () => ({ number: 79 }), localHead: async () => 'bbb', holds: async () => false,
    pr: async () => ({ state, head: 'aaa', branch: 'work', checks: {} }), branchFacts: async () => ({ tip: 'bbb', prs: [] }) };
  const adapters = { githubFor: () => hub, agent: {} };
  return { db, call: () => landingState({ db, run: 'R-1#1', ticket: db.ticket('R-1'), outputs: {}, adapters }) };
}

test('no shared history and a recorded merge: the work is landed', async () => {
  const w = world();
  w.db.addEvent({ key: 'engine:merged:R-1#1:79', source: 'engine', type: 'pr.merged', ticket: 'R-1', payload: { number: 79 } }, { handled: true });
  assert.equal((await w.call()).on, 'merged');
});

test('no shared history and no recorded merge: the step ends with the replaced-repo cause, with no retry', async () => {
  const w = world('closed');
  const e = await w.call().then(() => null, x => x);
  assert.equal(e?.faultCause, 'replaced-repo');
  assert.equal(e.final, true);
  assert.match(e.message, /replaced by a new one of the same name/);
});

test('another fault of the comparison is not taken for it', async () => {
  const w = world();
  const adapters = { githubFor: () => ({ slug: 'o/app', changed: () => Promise.reject(new Error('boom')), findPr: async () => ({ number: 79 }), localHead: async () => 'bbb', holds: async () => false, pr: async () => ({ state: 'merged', head: 'aaa', checks: {} }), branchFacts: async () => ({ tip: 'bbb', prs: [] }) }), agent: {} };
  const e = await landingState({ db: w.db, run: 'R-1#1', ticket: w.db.ticket('R-1'), outputs: {}, adapters }).then(() => null, x => x);
  assert.equal(e?.message, 'boom');
});
