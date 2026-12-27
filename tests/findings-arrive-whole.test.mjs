// No finding reaches the owner, or a ticket filed from his pick, cut off mid sentence (owner, 2026-12-18: "why is text getting
// ellipsified ... mid stence", "Text seems cut off after "...And the""). A cut finding is mended from the run's report, else sent back
// to the run; a finding's own title is shown in full; an open pick question with cut findings is mended at start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { answer, ask } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { pickQuestion, labelOf, mendCutPicks, cutFindings, mendCut } from '../src/picks.mjs';
import { keepDocument } from '../src/documents.mjs';

const WHOLE = 'Current: The picture viewer opens each shot at full size and the page scrolls sideways on a phone. Result: You cannot see the whole shot. Expected: The picture viewer fits each shot to the screen.';
const CUT = 'Current: The picture viewer opens each shot at full size and the page scrolls sideways on a… Result: You cannot see the whole shot. Expected: The picture viewer fits each shot…';
const TITLE = 'Fit every screenshot in the question pane to the width of the picture viewer on a phone';
const REPORT = `# App audit\n\n## ${TITLE}\n\n**Current:** The picture viewer opens each shot at full size and the page scrolls sideways on a phone.\n**Result:** You cannot see the whole shot.\n**Expected:** The picture viewer fits each shot to the screen.\n`;
const AUDIT = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };

function setup(outs, dir = null) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OSS-1', source: 'test', title: 'Conductor', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'OSS-2', source: 'test', title: 'App: full audit', parent: 'OSS-1', job: 'build', intent: 'open', labels: ['role:audit-pick'] });
  db.startRun({ id: 'OSS-2#1', ticket: 'OSS-2', job: 'build' });
  const seen = [];
  const adapters = { agent: { run: async a => { seen.push(a.instructions); return outs[Math.min(seen.length - 1, outs.length - 1)]; }, ...(dir ? { dir: () => dir } : {}) }, tracker: local({ db }) };
  const go = () => runJob(db, { run: 'OSS-2#1', runbook: AUDIT, ticket: db.ticket('OSS-2'), adapters, code: { report: () => 'reported' } });
  return { db, go, seen };
}
const finding = problem => ({ key: 'viewer-fit', title: TITLE, problem, visible: false });

test('a finding\'s own title over 80 characters is shown in full', () => {
  assert.ok(TITLE.length > 80);
  assert.equal(labelOf({ key: 'k', title: TITLE, text: 'x' }), TITLE);
  assert.equal(pickQuestion([{ key: 'k', title: TITLE, text: 'x' }]).choices[0].label, TITLE);
});

test('a cut finding is sent back to the run, and the question it asks holds the whole text', async () => {
  const { db, go, seen } = setup([{ status: 'done', result: 'One finding.', findings: [finding(CUT)] }, { status: 'done', result: 'One finding.', findings: [finding(WHOLE)] }]);
  const res = await go();
  assert.equal(res.state, 'waiting', res.error);
  assert.equal(seen.length, 2, 'the cut list went back once');
  assert.match(JSON.stringify(seen[1]), /cut a sentence short/);
  const q = db.openQuestion('OSS-2').body;
  assert.equal(cutFindings(q.picks).length, 0);
  assert.equal(q.picks[0].text, WHOLE);
  assert.ok(q.choices.every(c => !/(?:…|\.{3})(?:\s|$)/.test(`${c.label} ${c.description ?? ''}`)), JSON.stringify(q.choices));
});

test('a cut finding whose report the run attached is mended from it with no send-back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'whole-'));
  mkdirSync(join(dir, '.report'));
  writeFileSync(join(dir, '.report', 'audit.md'), REPORT);
  const { db, go, seen } = setup([{ status: 'done', result: 'One finding.', attachments: ['.report/audit.md'], findings: [finding(CUT)] }], dir);
  assert.equal((await go()).state, 'waiting');
  assert.equal(seen.length, 1);
  assert.equal(db.openQuestion('OSS-2').body.picks[0].text, WHOLE);
});

test('at start an open pick question with cut findings takes the full text from the run\'s report, and a ticket filed from it holds it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'whole-'));
  writeFileSync(join(dir, 'audit.md'), REPORT);
  const { db, go } = setup([{ status: 'done', result: 'x' }]);
  const doc = keepDocument(db, dir, 'audit.md');
  db.recordInputs('OSS-2#1', 'make', { documents: JSON.stringify({ result: 'x', documents: [doc] }) });
  const q = pickQuestion([{ key: 'viewer-fit', title: TITLE, text: CUT }]);
  const round = ask(db, 'OSS-2', q);
  db.setStep('OSS-2#1', 'make', 'waiting', { picks: { round, out: { status: 'done', result: 'x' } }, until: { kind: 'question', ticket: 'OSS-2', round } });
  db.moveRun('OSS-2#1', ['running'], 'waiting', { keepStage: true });
  assert.equal(cutFindings(db.openQuestion('OSS-2').body.picks).length, 1, 'the stored pick is cut');
  assert.equal(mendCutPicks(db), 1);
  const body = db.openQuestion('OSS-2').body;
  assert.equal(body.picks[0].text, WHOLE);
  assert.ok(body.evidence[0].endsWith(WHOLE));
  assert.equal(mendCutPicks(db), 0, 'a second start changes nothing');
  assert.ok(answer(db, 'OSS-2', { round, choice: TITLE }));
  await go();
  const filed = db.entries('OSS-2', 'pick').at(-1)?.body.findings ?? [];
  assert.equal(filed[0]?.body, WHOLE, JSON.stringify(filed));
});

test('a cut sentence the report does not hold stays as it is', () => {
  assert.equal(mendCut('Current: Nothing in the report says this sentence…', [REPORT]), 'Current: Nothing in the report says this sentence…');
  assert.equal(mendCut(CUT, []), CUT);
});

test('a quoted or bracketed ellipsis is not a cut sentence', () => {
  for (const text of ['Current: the page says "Loading..." forever.', 'Current: the call run(...) fails.', 'Current: the list is [a, b, ...] only.'])
    assert.equal(cutFindings([{ key: 'k', text }]).length, 0, text);
  assert.equal(cutFindings([{ key: 'k', text: 'Current: the page says it…' }]).length, 1);
});
