// docs/filing.md stays current: its examples are read by the engine's own parser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { doneWhenDetail } from '../src/stage.mjs';
import { problems } from '../scripts/check-filing.mjs';

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const guide = read('docs/filing.md');
const example = name => guide.match(new RegExp(`<!-- example:${name} -->\\n\`\`\`markdown\\n([\\s\\S]*?)\`\`\``))[1];

const head = { id: 'A-1', title: 'Parent: x', lane: 'l', body: example('outcome') };
const child = (id, line) => ({ id, title: 't', intent: 'open', job: 'build', line, labels: ['repo:r'], body: example('ticket') });

test('the guide examples pass the checker', () => {
  assert.equal(doneWhenDetail(head.body).length, 2);
  assert.deepEqual(problems(head, [child('A-2', 1), child('A-3', 2)]), []);
});

test('the checker names a missing ticket, label and line', () => {
  const found = problems(head, [{ ...child('A-2', null), labels: [] }]).join('\n');
  for (const want of ['line 1 has no ticket', 'one repo: label', 'must serve one line']) assert.ok(found.includes(want), want);
});

test('an outcome filed with no ticket passes', () => {
  assert.deepEqual(problems(head, []), []);
});

test('the skill points to the guide and the checker', () => {
  const skill = read('.claude/skills/outcome/SKILL.md');
  assert.ok(skill.includes('docs/filing.md') && skill.includes('scripts/check-filing.mjs'));
});
