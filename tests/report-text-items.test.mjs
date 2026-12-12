// A short report's done and left given as objects are read as their text, so the report saves on the first answer
// (OSS-2423 and OSS-2426 were sent back for "$.done[0]: expected string, got object", 2026-12-12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { saveAgentReport, mendTexts } from '../src/report.mjs';

test('done and left items given as objects save as their text', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O', source: 's', job: 'review', intent: 'cancelled' });
  const report = { outcome: 'O', kind: 'short', at: '2026-12-12T12:00:00Z', why: 'Folded into another outcome.',
    done: [{ text: 'The countdown.' }, { title: 'The Later button', ticket: 'OSS-1' }], left: [{ line: 'x', what: 'Nothing.' }] };
  const out = saveAgentReport(db, { run: 'O#1', key: 'O#1:report', ticket: db.ticket('O'), outputs: { report: { report } }, step: { id: 'report' } });
  assert.deepEqual(out, { saved: true, kind: 'short' });
  assert.deepEqual(db.report('O').done, ['The countdown.', 'The Later button']);
  assert.deepEqual(db.report('O').left, ['x']);
});

test('an object with no text is left for the check to refuse', () => {
  assert.deepEqual(mendTexts({ done: [{ n: 1 }, 'ok'] }).done, [{ n: 1 }, 'ok']);
});

// The shape slips sent back most in a day (2026-12-12): merged as a flag, files and repositories as bare texts, timeline items as
// `event`. Each mends without losing what the agent said.
test('a report with merged flags, bare file and repository texts and timeline events saves on the first answer', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O', source: 's', job: 'review', intent: 'cancelled' });
  const report = { outcome: 'O', kind: 'short', at: '2026-12-12T12:00:00Z', why: 'Stopped.', done: ['A'], left: ['B'],
    changed: { pullRequests: [{ repo: 'o/r', number: 4, title: 'Fix it', merged: true }], files: ['src/a.mjs'] },
    timeline: [{ at: '2026-12-12T11:00:00Z', event: 'Started.' }] };
  const out = saveAgentReport(db, { run: 'O#1', key: 'O#1:report', ticket: db.ticket('O'), outputs: { report: { report } }, step: { id: 'report' } });
  assert.deepEqual(out, { saved: true, kind: 'short' });
  const r = db.report('O');
  assert.equal(r.changed.pullRequests[0].merged, undefined);
  assert.deepEqual(r.changed.files, [{ path: 'src/a.mjs', what: 'Changed.' }]);
  assert.deepEqual(r.timeline, [{ at: '2026-12-12T11:00:00Z', text: 'Started.' }]);
});

test('a merged time and a timeline text are kept as given', () => {
  const r = mendTexts({ changed: { pullRequests: [{ merged: '2026-12-12T11:00:00Z' }] }, timeline: [{ at: 'x', text: 't', event: 'e' }], repos: [{ name: 'n', what: 'w' }] });
  assert.equal(r.changed.pullRequests[0].merged, '2026-12-12T11:00:00Z');
  assert.deepEqual(r.timeline[0], { at: 'x', text: 't', event: 'e' });
  assert.deepEqual(r.repos, [{ name: 'n', what: 'w' }]);
});
