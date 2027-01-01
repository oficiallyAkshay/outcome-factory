// A pull request marked feature carries its note: a title of 2 to 6 words, one sentence, a drawn picture. No
// motion, still or walkthrough is asked for. The gate check fails a feature without them; a fix needs nothing. The release reads
// it by pull request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { LAND, landingText } from '../src/landing.mjs';
import { parseResult, CONTRACT } from '../adapters/agent/result.mjs';

const read = f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

test('the build result carries the note, and the agent that lands the work is told to write its lines into the pull request', () => {
  const r = parseResult('RESULT: {"status":"done","result":"r","prKind":"feature","note":"Export a board as CSV","picture":".github/notes/x.svg"}');
  assert.equal(r.note, 'Export a board as CSV');
  assert.equal(parseResult('RESULT: {"status":"done","result":"r","prKind":"feature","title":"Export a board","note":"Export a board as CSV","motion":"a.gif"}').title, 'Export a board');
  for (const field of [/"note"/, /"picture"/, /"title" \(2 to 6 words/, /"noNote"/]) assert.match(CONTRACT, field);
  assert.doesNotMatch(CONTRACT, /"motion"|"still"|"motionFailed"/, 'the contract asks for no motion or still');
  const land = LAND({ branch: 'of/T-1' });
  for (const line of ['`Kind: feature`', '`Title:`', '`Note:`', '`Picture:`', '`No note: <why>`']) assert.ok(land.includes(line), line);
  assert.match(land, /update the open one of this branch with `gh pr edit`/, 'a changed note reaches the pull request');
  assert.doesNotMatch(land, /Motion|Still:|Steps/);
});

test('the build runbook tells the agent to write the note and draw its picture when it marks a pull request feature, and asks for no motion', () => {
  const build = read('template/index/build.md');
  assert.match(build, /"note"/);
  assert.match(build, /"picture"/);
  assert.doesNotMatch(build, /steps|walkthrough/i, 'the build instructions ask for no walkthrough');
  assert.doesNotMatch(read('template/index/review.md'), /Steps:|walkthrough/i);
  assert.match(build, /\.github\/notes\//);
  assert.doesNotMatch(build, /motion/i);
});

test('the plain-writing guide is public, in docs/, and lists the rules the check names', () => {
  const guide = read('docs/plain-writing.md');
  for (const rule of ['One sentence', 'Short sentences', 'Active voice', 'One name per thing', 'No jargon', 'Nothing private'])
    assert.match(guide, new RegExp(`\\*\\*${rule}\\*\\*`), rule);
  assert.match(read('AGENTS.md'), /docs\/plain-writing\.md/);
});

test('the review runbook holds the feature-note rule and lists its fixed examples', () => {
  const review = read('template/index/review.md');
  assert.match(review, /## Feature note/);
  assert.match(review, /picture must show that change/);
  assert.doesNotMatch(review, /motion/i);
  const rows = [...review.matchAll(/^\| (.+?) \| (fail: vague|pass) \|$/gm)].map(m => [m[1], m[2]]);
  assert.ok(rows.some(([note, verdict]) => note === 'Improves your workflow.' && verdict === 'fail: vague'), 'the runbook fails "Improves your workflow." as vague');
  assert.ok(rows.filter(r => r[1] === 'pass').length >= 2 && rows.filter(r => r[1] !== 'pass').length >= 2, 'both kinds of example are listed');
});

test('a feature under an outcome is told to name it on an "Outcome:" line, so the release holds its note; none under the fix outcome or with no outcome', () => {
  const db = open();
  for (const [id, parent] of [['OSS-10', null], ['OSS-11', 'OSS-10'], ['OSS-12', 'OSS-11'], ['OSS-20', null], ['OSS-21', 'OSS-20'], ['OSS-30', null]])
    db.upsertTicket({ id, source: 'local', job: 'build', title: id, ...(parent && { parent }) });
  const make = { id: 'make', kind: 'agent' };
  const runbook = { id: 'build', steps: [make, { id: 'landed', kind: 'wait', until: 'github.pr.merged' }] };
  const told = id => landingText(db, { runbook, step: make, ticket: db.ticket(id), run: `${id}#1`, rules: { filing: { alarms: { under: 'OSS-20' } } }, branch: `of/${id}` });
  assert.match(told('OSS-12'), /`Outcome: OSS-10`/);
  assert.doesNotMatch(told('OSS-21'), /Outcome:/, 'the standing fix outcome never closes');
  assert.doesNotMatch(told('OSS-30'), /Outcome:/, 'a ticket with no outcome');
});
