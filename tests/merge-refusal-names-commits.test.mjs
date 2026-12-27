// The screen before a merge on a cell reads copies of the pushed commits. Live, 2026-12-27: its refusal named the copies, so nobody
// could find the two commits it meant.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realCommits } from '../cell/receiver/outgoing.mjs';

const OWN = 'a1b2c3d4'.padEnd(40, '0'), COPY = 'e5f60718'.padEnd(40, '1');
const copies = new Map([[OWN, COPY]]);

test('a refusal names the commits of the branch, not the copies the screen read', () => {
  assert.equal(realCommits(`at private-word commit:${COPY.slice(0, 8)}:message:3`, copies), `at private-word commit:${OWN.slice(0, 8)}:message:3`);
  assert.equal(realCommits(`commit ${COPY}`, copies), `commit ${OWN}`);
});

test('other text and no refusal stay as they are', () => {
  assert.equal(realCommits('at private-word commit:deadbeef:README.md:3', copies), 'at private-word commit:deadbeef:README.md:3');
  assert.equal(realCommits(null, copies), null);
});
