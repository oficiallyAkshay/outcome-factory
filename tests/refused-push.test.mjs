// A push the screen refuses reaches the ticket's agent with the rule, file and line of each finding, and never the text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addedLines, findingsOf, countOf, keyOf, brief, stopReason } from '../src/refused-push.mjs';

const SECRET = 'zebra-marker-text';
const DIFF = `diff --git a/src/a.mjs b/src/a.mjs\n--- a/src/a.mjs\n+++ b/src/a.mjs\n@@ -3,0 +4,2 @@\n+const ok = 1;\n+const x = '${SECRET}';\n@@ -9 +11 @@\n-old\n+// ${SECRET} again\n`;

test('the added lines carry their new line numbers', () => {
  assert.deepEqual(addedLines(DIFF).map(l => [l.path, l.line]), [['src/a.mjs', 4], ['src/a.mjs', 5], ['src/a.mjs', 11]]);
});

test('each finding is a rule, a file and a line, and no text', () => {
  const found = findingsOf(DIFF, { words: [new RegExp(SECRET)] });
  assert.deepEqual(found, [{ rule: 'private-words', file: 'src/a.mjs', line: 5 }, { rule: 'private-words', file: 'src/a.mjs', line: 11 }]);
  const text = brief(found, 2) + stopReason(found);
  assert.ok(!text.includes(SECRET));
  assert.match(text, /private-words in src\/a\.mjs line 5/);
});

test('a finding the branch does not hold came from main: the agent is told to say so and stop', () => {
  assert.equal(countOf('spillproof pre-push: refused: private-word x3\nspillproof pre-push: refused: owner x1'), 4);
  const text = brief(findings1(), 3);
  assert.match(text, /2 more findings came from main/);
  assert.match(text, /not yours to change/);
});
const findings1 = () => [{ rule: 'private-words', file: 'a', line: 1 }];

test('the same findings give the same key in any order, and other findings another', () => {
  const a = { rule: 'r', file: 'f', line: 1 }, b = { rule: 'r', file: 'f', line: 2 };
  assert.equal(keyOf([a, b], 2), keyOf([b, a], 2));
  assert.notEqual(keyOf([a], 1), keyOf([b], 1));
});

// Replays a run record: the screen refused a branch whose only own text was in the NAME of a changed file. No added line held a finding,
// so the refusal was taken for text from main, flattened uselessly and then stopped as push-screen-main-text.
test('a private word in the name of a changed file is a finding of the branch, at line 0, and no text is shown', () => {
  const diff = `diff --git a/docs/${SECRET}.md b/docs/${SECRET}.md\n--- /dev/null\n+++ b/docs/${SECRET}.md\n@@ -0,0 +1 @@\n+clean line\n`;
  const found = findingsOf(diff, { words: [new RegExp(SECRET)] });
  assert.deepEqual(found, [{ rule: 'private-words', file: `docs/${SECRET}.md`, line: 0 }]);
  assert.deepEqual(findingsOf('diff --git a/x b/x\n--- a/x\n+++ /dev/null\n', { words: [/x/] }), [], 'a deleted file has no new name');
});
