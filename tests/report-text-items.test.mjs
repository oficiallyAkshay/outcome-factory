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
