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
import { draftProblems } from '../scripts/check-filing.mjs';
import { checkFiling } from '../src/filing-check.mjs';
import { lineFault } from '../src/filing.mjs';
import { checkPlan, shapePlan } from '../src/filing-door.mjs';
import { open } from '../src/db.mjs';

const script = fileURLToPath(new URL('../scripts/check-filing.mjs', import.meta.url));

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const guide = read('docs/filing.md');
const example = (name, lang = 'markdown') => guide.match(new RegExp(`<!-- example:${name} -->\\n(\`{3,})${lang}\\n([\\s\\S]*?)\\1`))[2];
const plan = JSON.parse(example('plan', 'json'));

const head = { id: 'A-1', title: 'Parent: x', body: example('outcome') };
const problems = (h, kids) => checkFiling(h, kids, { streamOf: () => ({ id: 'l', mode: 'live' }), repos: ['r'] }).faults.map(f => `${f.ticket}: ${f.text}`);
const child = (id, line) => ({ id, title: 't', intent: 'open', job: 'build', line, labels: ['repo:r'], body: shapePlan(plan).tickets[0].body });

test('the guide describes one way to file, and its plan passes the filing check before any write', () => {
  assert.equal((guide.match(/^## \d\./gm) ?? []).length, 3);
  assert.match(guide, /outcome-factory file <plan file>/);
  assert.doesNotMatch(guide, /After filing|PUT \/api\/tickets/);
  assert.match(guide, /filed only from a receipt with every row `done`/);
  const db = open();
  db.upsertTicket({ id: 'OSS-12', source: 't', title: 'Parent: other work', body: '', job: 'review', intent: 'open', labels: [], repo: 'app' });
  const r = checkPlan(db, plan, { streamsFor: () => () => ({ id: 'l', mode: 'live' }), inStream: () => ['OSS-12'], repos: ['app'] });
  assert.deepEqual(r.faults, []);
  assert.equal(doneWhenDetail(shapePlan(plan).body).length, 2);
  assert.deepEqual(draftProblems(example('outcome')), []);
  assert.deepEqual(problems(head, [child('A-2', 1), child('A-3', 2)]), []);
});

test('the checker names a missing ticket, label and line', () => {
  const found = problems(head, [{ ...child('A-2', null), labels: [] }]).join('\n');
  for (const want of ['line 1 "Waits are visible" has no session ticket', 'one repo: label', 'must serve one line']) assert.ok(found.includes(want), want);
});

// A child read as the tracker adapter reads it: Linear's Backlog maps to held, its Todo (type unstarted) to open.
const tracker = statusMap({ in: { Backlog: 'held', backlog: 'held', unstarted: 'open' }, out: {} });
const filedIn = (state, type) => ({ ...child('A-3', 2), intent: tracker.intentOf(tracker.stageOf({ name: state, type })) });

test('a child filed in Backlog fails the check, and the same child in Todo passes', () => {
  assert.notDeepEqual(problems(head, [child('A-2', 1), filedIn('Backlog', 'backlog')]), []);
  assert.deepEqual(problems(head, [child('A-2', 1), filedIn('Todo', 'unstarted')]), []);
});

test('an outcome filed with no ticket fails on each line', () => {
  assert.deepEqual(problems(head, []), ['A-1: line 1 "Waits are visible" has no session ticket', 'A-1: line 2 "Questions are named" has no session ticket']);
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

test('a draft with a 17-word line title exits non-zero and names the line, with no engine or tracker call', () => {
  const long = Array.from({ length: 17 }, (_, i) => `word${i + 1}`).join(' ');
  const body = example('outcome').replace(/^(\s*[-*]\s*)(.+)$/m, `$1${long}`);
  const r = draftRun(body);
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stdout.includes(`line 1 title is over 16 words: "${long}"`), r.stdout);
  assert.doesNotMatch(r.stderr, /network call|engine\.json/);
});

test('a line title that names its claim and its target passes the draft check and a review plan', () => {
  const title = 'The approved setup catches a first leak on a fresh Mac and a fresh Linux machine';
  const r = draftRun(example('outcome').replace(/^(\s*[-*]\s*)(.+)$/m, `$1${title}`));
  assert.equal(r.status, 0, r.stdout);
  assert.equal(lineFault(`${title}\nOne miss sets the count back to 0.`), null);
  assert.equal(lineFault('Blocks nothing wrong on 100 real pushes\nThe 100 include merges.'), null);
  assert.match(lineFault(`${title} and then two more`), /at most 16 words/);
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

// This repository's own sessions meet the same hook the engine installs in every repository (src/filing-hook.mjs).
test('the project settings run the filing hook on every tracker save', () => {
  const pre = JSON.parse(read('.claude/settings.json')).hooks.PreToolUse;
  const h = pre.find(x => x.hooks.some(y => y.command.includes('src/filing-hook.mjs')));
  assert.ok(h, 'the hook is set');
  for (const name of ['mcp__claude_ai_Linear__save_issue', 'mcp__linear__create_issue']) assert.match(name, new RegExp(`^(${h.matcher})$`));
});

test('the guide sizes a proof count by how often the case happens', () => {
  assert.match(guide, /weekly or less often, use a small count: 4 by default/);
  assert.match(guide, /reads not met, or waiting, on the day it is filed/);
  assert.match(guide, /4 of the newest 4 weekly rounds finished on time/);
});

test('the guide says a proof is one number against a limit, with no holds, named rows and what it needs', () => {
  for (const re of [/One number against a limit, read fresh at each check/, /No holds\./, /Name the rows\./, /Say what it needs\./, /only 0 of 3 failure drills have run yet/, /closes when its code merges, and nothing holds it open to see the number/])
    assert.match(guide, re);
});

test('the guide puts its principles and proof rules before the steps, and says how to audit, split, check and change', () => {
  const order = ['## The principles', '## Proofs', '## Lines and tickets', '## Split the work into outcomes', '## Check that the number can arrive',
    '## Audit an existing work stream', '## 1. Write the filing plan', '## Watch the first readings', '## Change a filed line'].map(h => guide.indexOf(`\n${h}\n`));
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), String(order));
});

test('a miss restarts no count anywhere in the guide', () => {
  assert.doesNotMatch(guide, /sets? the count (back )?to 0/);
});

test('each link of the guide to its own headings and to another page is there', () => {
  const slug = h => h.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s/g, '-');
  const heads = [...guide.matchAll(/^#+ (.+)$/gm)].map(m => slug(m[1])).concat([...guide.matchAll(/<a id="([^"]+)"/g)].map(m => m[1]));
  for (const [, to] of guide.matchAll(/\]\(([^)]+)\)/g))
    if (to.startsWith('#')) assert.ok(heads.includes(to.slice(1)), to);
    else assert.ok(read(`docs/${to}`).length > 0, to);
});

test('the guide names the four traps of a proof, each once, with a rare-event row', () => {
  for (const re of [/The whole claim:/, /A rare event:/, /Unread is never 0:/, /The source keeps each case:/])
    assert.equal(guide.match(new RegExp(re.source, 'g')).length, 1, String(re));
  assert.match(guide, /1,000 on GitHub/);
  assert.match(guide, /The slowest of the newest 4 planted harmless emergencies was answered within 10 minutes/);
});

test('the guide\'s schedule example files with no ticket and passes the plan check', () => {
  const p = JSON.parse(example('schedule', 'json'));
  assert.deepEqual(p.tickets, []);
  const db = open();
  db.upsertTicket({ id: 'O-41', source: 't', title: 'Parent: first', body: '## Done when\n\n- Done\n      It is done.\n', job: 'review', intent: 'open', repo: 'r' });
  const c = checkPlan(db, p, { repos: ['r'], streamsFor: () => () => ({ id: 'l', mode: 'live' }) });
  assert.deepEqual(c.faults.map(f => f.text), []);
});
