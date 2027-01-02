// The review prompt is given by mode: a watch look or a gaps look gets no Completion audit and no Filing section, and the
// owner-question rules have one home (template/index/owner-question.md), appended to the build and review prompts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeIndex, reviewMode, SHIPPED } from '../src/instructions.mjs';

const file = name => join(mkdtempSync(join(tmpdir(), 'of-modes-')), 'index', name);
const text = (name, mode) => composeIndex({ file: file(name), mode }).text;
const lines = (state, gapsOnly) => [{ kind: 'lines', lines: [{ line: 1, state }], ...(gapsOnly ? { gapsOnly } : {}) }];

test('the mode of a review run comes from its earlier step outputs', () => {
  assert.equal(reviewMode({ filing: { only: true } }), 'filing');
  assert.equal(reviewMode({ children: lines('open', true) }), 'gaps');
  assert.equal(reviewMode({ children: [{ kind: 'lines', lines: [], judge: [1] }] }), 'whole', 'the retired judge list names no mode');
  assert.equal(reviewMode({ children: lines('wait') }), 'watch');
  assert.equal(reviewMode({ children: lines('open') }), 'whole');
  assert.equal(reviewMode({}), 'whole');
});

test('a watch look or a gaps look has no Completion audit or Filing section and is under 24 KB', () => {
  for (const mode of ['watch', 'gaps']) {
    const t = text('review.md', mode);
    assert.doesNotMatch(t, /^## Completion audit/m, mode);
    assert.doesNotMatch(t, /^## Filing/m, mode);
    assert.ok(Buffer.byteLength(t) < 24 * 1024, `${mode}: ${Buffer.byteLength(t)} bytes`);
    assert.match(t, /Unread is never 0/, mode);
  }
});

test('the whole review keeps the audit and filing sections, a filing-only run keeps filing', () => {
  assert.match(text('review.md', 'whole'), /^## Completion audit/m);
  assert.match(text('review.md', 'whole'), /^## Filing/m);
  assert.match(text('review.md', 'filing'), /^## Filing/m);
  assert.doesNotMatch(text('review.md', 'filing'), /^## Completion audit/m);
});

test('the owner-question rules are in one file, given to the build and review prompts and held in neither', () => {
  const rules = readFileSync(join(SHIPPED, 'owner-question.md'), 'utf8');
  assert.match(rules, /Never one choice for all of them/);
  for (const name of ['build.md', 'review.md']) {
    assert.doesNotMatch(readFileSync(join(SHIPPED, name), 'utf8'), /Never one choice for all of them/, name);
    assert.match(text(name, name === 'review.md' ? 'whole' : null), /Never one choice for all of them/, name);
  }
});

test('lines the mode leaves out are not counted as missing from a board file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-modes-')), f = join(dir, 'index', 'review.md');
  mkdirSync(join(dir, 'index'));
  writeFileSync(f, 'A local rule.\n');
  const c = composeIndex({ file: f, mode: 'watch' });
  assert.ok(c.base.length > 0 && !c.base.some(l => /^## Completion audit/.test(l)));
  assert.deepEqual(c.ownLines, ['A local rule.']);
});

test('the proof-writing rules come from one text: whole review and filing get it, a gaps look or watch look a pointer', () => {
  const proof = 'PROOF RULES HOME';
  const of = mode => composeIndex({ file: file('review.md'), mode, proof }).text;
  for (const mode of ['whole', 'filing']) assert.match(of(mode), /PROOF RULES HOME/, mode);
  for (const mode of ['gaps', 'watch']) { assert.doesNotMatch(of(mode), /PROOF RULES HOME/, mode); assert.match(of(mode), /docs\/filing\.md/, mode); }
  assert.doesNotMatch(readFileSync(join(SHIPPED, 'review.md'), 'utf8'), /Ask three questions of each line/);
});

test('no mode of the review reads a line review any more', () => {
  for (const mode of ['whole', 'gaps', 'watch', 'filing']) assert.doesNotMatch(text('review.md', mode), /line review|`judge`/i, mode);
  assert.match(text('review.md', 'gaps'), /^## Gaps look/m);
  assert.doesNotMatch(text('review.md', 'whole'), /^## Gaps look/m);
});
