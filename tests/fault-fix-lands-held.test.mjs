// An open fault fix an older engine held open, at the check of the merge or at the deploy wait, ends done at its next look with no hand step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { mergeOf, freeKey } from '../src/fault-watch.mjs';

const runbook = { id: 'build', steps: [{ id: 'landed', kind: 'wait', until: 'github.pr.merged' }, { id: 'deployed', kind: 'wait', until: 'github.deploy.done' }] };

for (const [name, at] of [['the check of the merge', 'build/landed'], ['the deploy wait', 'build/deployed']]) {
  test(`an open fault fix that waits at ${name} ends done, and still holds its broken ticket until a release holds it`, async () => {
    const db = open(':memory:');
    db.upsertTicket({ id: 'O', source: 's', job: 'review', intent: 'open', title: 'Outcome' });
    db.upsertTicket({ id: 'F', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Fix the fault' });
    db.addEntry({ ticket: 'O', kind: 'made', key: 'diagnose:B-1:x', body: { id: 'F' } });
    db.startRun({ id: 'F#1', ticket: 'F', job: 'build', runbook });
    db.setPr('F#1', 7);
    if (at === 'build/deployed') db.setStep('F#1', 'build/landed', 'done', 'https://github.com/o/r/pull/7');
    db.setStep('F#1', at, 'waiting', { until: { kind: 'time', at: db.now() } });
    const github = { slug: 'o/r', pr: async () => ({ state: 'merged', head: 'h1', branch: 'b', checks: { failing: [], pending: [], cancelled: [] } }),
      mergeCommit: async () => 'abc', files: async () => ['src/a.mjs'], deploy: async () => 'failure' };
    const adapters = { tracker: { name: 'local', comment: async () => {} }, github };
    const { code, waits } = builtins(adapters);
    const r = await runJob(db, { run: 'F#1', runbook, ticket: db.ticket('F'), code, waits, adapters });
    assert.equal(r.state, 'done', JSON.stringify(r));
    db.moveRun('F#1', ['running'], 'done');
    assert.equal(db.ticket('F').stage, 'done');
    assert.ok(mergeOf(db, 'F'));
    assert.equal(db.kv(freeKey('F')), '0');
  });
}
