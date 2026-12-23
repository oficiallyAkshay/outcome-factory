// A preview of the done report of an outcome that is still open: written like a full report, kept apart, never saved as its report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { saveAgentReport, wantReport, reportData, reportsDue, PREVIEW } from '../src/report.mjs';

const full = () => ({ outcome: 'O', kind: 'full', at: '2026-12-23T12:00:00Z', achieved: 'Done so far.', missed: [], changed: {},
  lines: [{ text: 'A line', state: 'open', evidence: 'Not yet.' }],
  impact: [{ label: 'Space freed', value: 1, unit: 'GB', source: { kind: 'command', ref: 'tool', metric: 'Space freed' } }] });
const save = (db, report) => saveAgentReport(db, { run: 'O#1', key: 'O#1:report', ticket: db.ticket('O'), outputs: { data: { kind: 'full' }, report: { report } }, step: { id: 'report' } });

test('an open outcome gets a preview only when asked: a full report kept under the preview key, no report saved, no landed event', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O', source: 's', job: 'review' });
  assert.match(wantReport(db, 'O').error, /only a closed outcome/);
  assert.deepEqual(wantReport(db, 'O', { preview: true }), { ok: true });
  assert.deepEqual(reportsDue(db), ['O']);
  assert.equal(reportData(db, db.ticket('O')).kind, 'full', 'the agent writes a full report');
  assert.deepEqual(save(db, full()), { saved: false, preview: true, kind: 'full' });
  assert.equal(db.report('O'), null, 'nothing is saved as the report');
  assert.equal(JSON.parse(db.kv(`${PREVIEW}O`)).achieved, 'Done so far.');
  assert.equal(db.pendingEvents().filter(e => e.type === 'report.landed').length, 0);
});

test('a preview that does not fit the report shape goes back to the agent and is not kept', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O', source: 's', job: 'review' });
  assert.throws(() => save(db, { ...full(), lines: [] }), /wrong shape/);
  assert.equal(db.kv(`${PREVIEW}O`), null);
});

test('the API makes the preview of an open outcome and reads it with ?preview=1, live, while the report stays 404', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O', source: 's', job: 'review' });
  const srv = createApi(db, { impactReaders: { command: async () => 7 } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/tickets/O/report`, { method: 'POST' })).status, 409);
    assert.equal((await fetch(`${base}/api/reports/O?preview=1`)).status, 404);
    assert.equal((await fetch(`${base}/api/tickets/O/report?preview=1`, { method: 'POST' })).status, 202);
    assert.equal(db.pendingEvents().find(e => e.type === 'report').payload.preview, true);
    save(db, full());
    const r = await (await fetch(`${base}/api/reports/O?preview=1`)).json();
    assert.equal(r.impact[0].value, 7);
    assert.equal((await fetch(`${base}/api/reports/O`)).status, 404);
  } finally { srv.close(); }
});
