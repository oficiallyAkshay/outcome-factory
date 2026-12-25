// An outcome review that asks about a page or a site gets the same page and preview handling as a build's question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { pageLack, PAGE_ASK } from '../src/pages.mjs';

const apply = async (question, repoInfo = {}) => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', repo: 'site' });
  const { code } = builtins({ tracker: { name: 'fake' } }, { repoInfo });
  const ctx = { db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'ask', result: 'r', question } } };
  let error = null;
  try { await code['outcome.apply'](ctx); } catch (e) { error = e; }
  return { db, error };
};
const Q = { text: 'Which look do you want for the page?', choices: ['Plain', 'Bold'], suggestion: 'Plain', evidence: 'a test' };
const SHA = 'abc1234def';

test('pageLack counts a preview as named only when it has a commit', () => {
  assert.equal(pageLack({ text: 'Which look do you want for the page?', preview: true }, { html: true }).length, 1);
  assert.equal(pageLack({ text: 'Which look do you want for the page?', preview: { commit: SHA } }, { html: true }).length, 0);
  assert.match(PAGE_ASK(['x'], 't'), /"preview": \{"commit"/);
});

test('a review question about a page with no page or preview goes back once', async () => {
  const { error, db } = await apply({ ...Q, text: 'Which look do you want for index.html?' });
  assert.ok(error?.reask, 'sent back');
  assert.equal(db.entries('G', 'question').length, 0);
});

test('a review question keeps its preview commit when the repository has a preview command', async () => {
  const { error, db } = await apply({ ...Q, preview: { commit: SHA } }, { site: { preview: { command: 'npm start' } } });
  assert.equal(error, null);
  assert.deepEqual(db.entries('G', 'question')[0].body.preview, { commit: SHA });
});

test('a review preview for a repository with no preview command goes back once', async () => {
  const { error } = await apply({ ...Q, preview: { commit: SHA } }, {});
  assert.match(error?.reask ?? '', /no preview command/);
});
