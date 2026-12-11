// docs/filing.md stays current: its examples are read by the engine's own parser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { doneWhenDetail } from '../src/stage.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { problems, draftProblems } from '../scripts/check-filing.mjs';

const script = fileURLToPath(new URL('../scripts/check-filing.mjs', import.meta.url));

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

const draft7 = `Every filed ticket is found again.

## Done when

- [ ] Filing twice creates no second ticket for the same line
- [ ] Ranking puts the oldest open ticket first
- [ ] Proof
- [ ] Idempotent re-runs leave the board unchanged after a crash
- [ ] Each ticket names its outcome line
- [ ] A test proves every line on real data
- [ ] Results are ranked
`;

test('a 7-line requirement draft is refused by the draft check', () => {
  const found = draftProblems(draft7);
  assert.equal(found.filter(f => f.includes('no description under it')).length, 7);
  assert.ok(found.some(f => f.includes('line 3 title is under 2 words')));
  assert.ok(found.some(f => f.includes('line 1 title is over 5 words')));
  const run = spawnSync(process.execPath, [script, '--draft', '-'], { input: draft7, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /draft: line 7 has no description under it/);
});

test('the guide outcome example passes the draft check', () => {
  assert.deepEqual(draftProblems(example('outcome')), []);
  const run = spawnSync(process.execPath, [script, '--draft', '-'], { input: example('outcome'), encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.equal(run.stdout.trim(), 'draft: ok');
});

test('the skill checks the draft before the reviewer and keeps fixes inside lines', () => {
  const skill = read('.claude/skills/outcome/SKILL.md');
  const attack = skill.slice(skill.indexOf('## 3. Attack'), skill.indexOf('## 4.'));
  assert.ok(attack.indexOf('check-filing.mjs --draft') >= 0 && attack.indexOf('check-filing.mjs --draft') < attack.indexOf('fresh reviewer'));
  assert.match(attack, /each fix goes into the sentence under an existing line or into Rulings, never into a new line/i);
});
