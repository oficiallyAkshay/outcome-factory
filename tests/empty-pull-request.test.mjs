// A pull request that changes no file stopped the merge step 4 times with no cause. It is now closed, the run ends with no
// pull request, and the refusal carries its own cause code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { NO_CHANGE } from '../adapters/github.mjs';
import { CODES } from '../src/fault-record.mjs';

const empty = () => Object.assign(new Error('pull request 56 not merged: it changes no files'), { kind: 'refused', faultCause: 'empty-pull-request' });

test('an empty pull request is closed and the arm and merge steps end with no pull request', async () => {
  for (const step of ['github.pr.arm', 'github.pr.merge']) {
    const db = open(':memory:');
    const closed = [];
    const github = { armMerge: async () => { throw empty(); }, merge: async () => { throw empty(); }, closePr: async (n, c) => { closed.push([n, c]); }, pr: async () => ({ state: 'open', checks: { failing: [], pending: [], cancelled: [] } }), files: async () => ['a'] };
    const { code } = builtins({ github });
    db.upsertTicket({ id: 'T', source: 's', job: 'build', intent: 'open', title: 't', body: 'g\n\n## Done when\n- x' });
    db.startRun({ id: 'T#1', ticket: 'T', job: 'build' });
    db.setPr('T#1', 56);
    const out = await code[step]({ db, run: 'T#1', ticket: db.ticket('T'), outputs: {}, step: {} });
    assert.equal(out, NO_CHANGE, step);
    assert.equal(closed[0][0], 56);
  }
});

test('the empty pull request refusal has its own cause code', () => {
  assert.ok(CODES['empty-pull-request']);
});
