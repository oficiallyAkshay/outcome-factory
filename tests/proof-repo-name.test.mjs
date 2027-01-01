// A proof that names a repository by its short name is stored with the full name; a name no repository matches is refused with
// the reason (src/proof-write.mjs resolveProofRepos, writeProofs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { writeProofs, proofsFaults } from '../src/proof-write.mjs';
import { isOwnProof } from '../src/line-proof.mjs';

const info = { 'demo-engine': { github: 'acme/demo' }, site: { github: 'acme/demo-site' } };
const proof = repo => ({ target: 'yes', window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'pull-request', repo, number: 3, select: 'field:merged' }, readOn: 'anywhere' });
test('a short name that matches one repository is stored as the full name', async () => {
  const db = open();
  const { addGoal } = await import('../src/outcomes.mjs');
  const t = addGoal(db, { text: 'Ship it\n\n## Done when\n\n* It ships\n* It stays' }, { repos: null });
  writeProofs(db, t.id, [{ line: 1, proof: proof('demo') }], { repoInfo: info });
  assert.equal(db.lines(t.id)[0].proof.source.repo, 'acme/demo');
  writeProofs(db, t.id, [{ line: 2, proof: proof('site') }], { repoInfo: info });
  assert.equal(db.lines(t.id)[1].proof.source.repo, 'acme/demo-site');
});

test('a name that matches no repository is refused with the reason, and nothing is written', async () => {
  const db = open();
  const { addGoal } = await import('../src/outcomes.mjs');
  const t = addGoal(db, { text: 'Ship it\n\n## Done when\n\n* It ships' }, { repos: null });
  const before = db.lines(t.id)[0].proof;
  assert.ok(isOwnProof(before), 'a new line has its own judged proof (src/line-proof.mjs)');
  assert.throws(() => writeProofs(db, t.id, [{ line: 1, proof: proof('nowhere') }], { repoInfo: info }), /"nowhere" matches no repository of the engine/);
  assert.deepEqual(db.lines(t.id)[0].proof, before, 'the refused proof is not written');
  assert.match(proofsFaults([{ line: 1, proof: proof('nowhere') }], 1, { repoInfo: info })[0], /matches no repository/);
  assert.deepEqual(proofsFaults([{ line: 1, proof: proof('demo') }], 1, { repoInfo: info }), []);
});
