// docs/filing.md stays current: its examples are read by the engine's own parser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { doneWhenDetail } from '../src/stage.mjs';
import { statusMap } from '../adapters/tracker/core.mjs';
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

// A child read as the tracker adapter reads it: Linear's Backlog maps to held, its Todo (type unstarted) to open.
const tracker = statusMap({ in: { Backlog: 'held', backlog: 'held', unstarted: 'open' }, out: {} });
const filedIn = (state, type) => ({ ...child('A-3', 2), intent: tracker.intentOf(tracker.stageOf({ name: state, type })) });

test('a child filed in Backlog fails the check, and the same child in Todo passes', () => {
  assert.notDeepEqual(problems(head, [child('A-2', 1), filedIn('Backlog', 'backlog')]), []);
  assert.deepEqual(problems(head, [child('A-2', 1), filedIn('Todo', 'unstarted')]), []);
});

test('an outcome filed with no ticket passes', () => {
  assert.deepEqual(problems(head, []), []);
});

test('the skill points to the guide and the checker, and checks the draft before filing', () => {
  const skill = read('.claude/skills/outcome/SKILL.md');
  assert.ok(skill.includes('docs/filing.md') && skill.includes('scripts/check-filing.mjs'));
  const step = skill.slice(skill.indexOf('## 4. Approve and file'));
  assert.ok(step.indexOf('--draft') >= 0 && step.indexOf('--draft') < step.indexOf('<outcome id>'));
});

// A draft run with HOME holding no engine config and fetch made to throw: a run that read the
// engine config or called the engine or tracker would fail instead of printing its result.
const draftRun = body => {
  const home = mkdtempSync(join(tmpdir(), 'of-draft-'));
  const file = join(home, 'draft.md');
  writeFileSync(file, body);
  const noFetch = 'data:text/javascript,globalThis.fetch=()=>{throw new Error("network call")}';
  return spawnSync(process.execPath, ['--import', noFetch, script, '--draft', file], {
    encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home },
  });
};

test('a clean draft prints ok with no engine or tracker call', () => {
  const r = draftRun(example('outcome'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'draft: ok');
});

test('a draft with a 6-word line title exits non-zero and names the line, with no engine or tracker call', () => {
  const body = example('outcome').replace(/^(\s*[-*]\s*)(.+)$/m, '$1One two three four five six');
  const r = draftRun(body);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /line 1 title is over 5 words: "One two three four five six"/);
  assert.doesNotMatch(r.stderr, /network call|engine\.json/);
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
