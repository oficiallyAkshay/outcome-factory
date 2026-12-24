// A pick question shows the owner readable choices, never slugs; the key stays the slug underneath.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask } from '../src/questions.mjs';
import { pickQuestion, picksOf, backfillPickLabels, labelOf, NONE, ELSE } from '../src/picks.mjs';

// Findings as the live audits gave them: the key is a slug, the title is a sentence (one is cut with "..." by the older reader).
const REAL = [
  ['make-the-version-check-require-a-newer-version', 'Make the version check require a newer version than main', 'Make the version check require a newer version than main'],
  ['make-the-required-check-run-on-the-tree', 'Make the required check run on the tree that lands', 'Make the required check run on the tree that lands'],
  ['stop-the-live-plugin-posting-its-token-and', 'Stop the live plugin posting its token and raw payloads to the fixed port 47800, which the service may not own; when ...', 'Stop the live plugin posting its token and raw payloads to the fixed port 47800'],
  ['count-only-chrome-itself-when-deciding-a-chrome', 'Count only Chrome itself when deciding a Chrome copy is in use', 'Count only Chrome itself when deciding a Chrome copy is in use'],
  ['put-the-background-job-back-on-the-installed', 'Put the background job back on the installed copy and make diagnose catch a missing or temporary path', 'Put the background job back on the installed copy and make diagnose catch a'],
  ['check-the-owner-before-the-eight-git-runs', 'Check the owner before the eight git runs per rebuildable folder (src/rebuildables.mjs:98-137)', 'Check the owner before the eight git runs per rebuildable folder (src/rebuildables'],
  ['stop-testing-on-node-20-ci-cost-small', 'Stop testing on Node 20 (ci-cost, small)', 'Stop testing on Node 20 (ci-cost'],
  ['make-the-site-check-read-script-files-correctness', 'Make the site check read script files (correctness, small)', 'Make the site check read script files (correctness'],
];
const findings = REAL.map(([key, title]) => ({ key, title, text: `${title}. Evidence: somewhere.` }));

test('the choices are the readable titles in sentence case, never slugs', () => {
  const q = pickQuestion(findings);
  const labels = q.choices.slice(0, REAL.length).map(c => c.label);
  assert.equal(labels[0], 'Make the version check require a newer version than main');
  assert.equal(labels[2], 'Stop the live plugin posting its token and raw payloads to the fixed port 47800');
  assert.ok(labels.every(l => /^[A-Z]/.test(l) && !/^[a-z0-9]+(-[a-z0-9]+)+$/.test(l) && !/\.$/.test(l)), labels.join(' | '));
  assert.equal(labels[4], 'Put the background job back on the installed copy and make diagnose catch a missing or temporary path', 'a finding\'s own title is shown in full (owner, 2026-12-18)');
  assert.deepEqual(q.choices.slice(-2).map(c => c.label), [NONE, ELSE]);
  assert.equal(q.suggestion, labels[0]);
});

test('a finding with no usable title is labelled by the first clause of its text; labels stay unique', () => {
  assert.equal(labelOf({ key: 'a-b', title: 'a-b', text: 'the retry loop never stops: it spins on a 500' }), 'The retry loop never stops');
  assert.equal(labelOf({ key: 'x', title: '', text: 'Missing check on the token, which lets anyone in' }), 'Missing check on the token');
  const q = pickQuestion([{ key: 'one', title: 'Fix the door', text: 't1' }, { key: 'two', title: 'Fix the door.', text: 't2' }]);
  assert.deepEqual(q.choices.slice(0, 2).map(c => c.label), ['Fix the door', 'Fix the door (2)']);
});

test('an answer by label, or by the old slug, maps to the key; the description is the plain part, never the label again', () => {
  const q = pickQuestion(findings);
  assert.deepEqual(picksOf(q, { choice: 'Make the required check run on the tree that lands' }).keys, ['make-the-required-check-run-on-the-tree']);
  assert.deepEqual(picksOf(q, { choice: 'make-the-version-check-require-a-newer-version; Stop testing on Node 20' }).keys, ['make-the-version-check-require-a-newer-version', 'stop-testing-on-node-20-ci-cost-small']);
  assert.equal(q.choices[2].description, undefined, 'a description that only repeats the label is left out');
  assert.match(q.evidence[2], /raw payloads/);
  assert.equal(picksOf(q, { choice: NONE }).none, true);
});

test('an open question asked with slug labels gets a readable view at start; a repeat changes nothing', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A-1', source: 'test', title: 'Audit', job: 'build', intent: 'open' });
  const old = pickQuestion(findings);
  const slugged = { ...old, choices: old.choices.map((c, i) => (i < REAL.length ? { ...c, label: REAL[i][0] } : c)), suggestion: REAL[0][0], picks: old.picks.map(({ label, ...p }) => p) };
  ask(db, 'A-1', slugged);
  assert.equal(db.openQuestion('A-1').body.choices[0].label, REAL[0][0]);
  assert.equal(backfillPickLabels(db), 1);
  const body = db.openQuestion('A-1').body;
  assert.equal(body.choices[0].label, 'Make the version check require a newer version than main');
  assert.deepEqual(picksOf(body, { choice: REAL[1][0] }).keys, [REAL[1][0]], 'the old slug still names the finding');
  assert.deepEqual(picksOf(body, { choice: 'Make the required check run on the tree that lands' }).keys, [REAL[1][0]]);
  assert.equal(backfillPickLabels(db), 0);
});

test('an open labelled pick question in the older wording is no longer rewritten: its words stay as asked', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A-2', source: 'test', title: 'Audit', job: 'build', intent: 'open' });
  const q = pickQuestion(findings);
  ask(db, 'A-2', { need: { kind: 'ticket' }, ...q, text: q.text.replace('things to fix. Pick the ones to fix, or pick none.', 'things. Pick each one to file as a ticket, or pick none.') });
  assert.equal(backfillPickLabels(db), 0);
  assert.match(db.openQuestion('A-2').body.text, /Pick each one to file as a ticket/);
});
