// A board whose build runbook has no deployed step still holds a merged fault fix open (the hold starts at the landed wait).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { endOf, mergeOf } from '../src/fault-watch.mjs';

test('a landed fault fix ends at its merge, with a merge record and the broken-ticket flag, when the runbook has no deployed step', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'O', source: 's', job: 'review', intent: 'open', title: 'Outcome' });
  db.upsertTicket({ id: 'F', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Fix the fault' });
  db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B-1:x', body: { id: 'F' } });
  db.startRun({ id: 'F#1', ticket: 'F', job: 'build' });
  db.setPr('F#1', 7);
  const github = { slug: 'o/r', pr: async () => ({ state: 'merged', head: 'h1', branch: 'b', checks: { failing: [], pending: [], cancelled: [] } }),
    mergedIn: async () => ({ commit: 'abc', version: null }), mergeCommit: async () => 'abc', files: async () => ['tests/x.test.mjs'], releaseOf: async () => '0.0.1', startRelease: async () => {} };
  const { waits } = builtins({ tracker: { name: 'local', comment: async () => {} }, github });
  const outputs = { make: { faultTest: { file: 'tests/x.test.mjs', name: 'the cause' } } };
  const got = await waits['github.pr.merged']({ db, run: 'F#1', ticket: db.ticket('F'), outputs, step: {} });
  assert.ok(got, 'the landed step passes at once: the merge is held and no pass is waited for');
  assert.ok(mergeOf(db, 'F'), 'faultmerged is recorded');
  assert.ok(db.kv('faultfree:F') != null, 'the broken ticket flag is written: 0 until the engine holds the merge');
  assert.equal(endOf(db, 'F').body.read.reason, 'merged');
});
