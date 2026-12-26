// A part the owner told a ticket to skip is no open part (src/build-findings.mjs skipAnswer, recordSkips).
// Live, 2026-12-25: "skip only the npm publish. do the rest" was listed in leftOut, filed as a ticket, and asked of him again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { missingOf } from '../src/build-findings.mjs';
import { local } from '../adapters/tracker/local.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const PART = 'publish the package to the registry';
const WORDS = 'skip only the registry publish. do the rest';

function setup(entry, { engineDecided = false } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'The package ships', body: 'Goal\n\n## Done when\n- The package is built\n- The package is published to the registry', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'B-1', source: 'test', title: 'Set up the publisher', parent: 'O-1', job: 'build', intent: 'open', repo: 'pkg', line: 2 });
  db.addEntry({ ticket: 'B-1', kind: 'question', round: 1, key: 'q:B-1:1', body: { text: 'Set up the publisher?' } });
  db.addEntry({ ticket: 'B-1', kind: 'answer', round: 1, key: 'a:B-1:1', body: { choice: 'Skip it', text: WORDS } });
  if (engineDecided) db.addEntry({ ticket: 'B-1', kind: 'decision', round: 1, key: 'decided:B-1:1', body: { question: 'Set up the publisher?', choice: 'Skip it', why: 'engine' } });
  const adapters = { agent: { run: async () => ({ status: 'done', result: 'Did the rest.', leftOut: [entry] }) }, tracker: local({ db }) };
  db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build' });
  const go = () => runJob(db, { run: 'B-1#1', runbook: BUILD, ticket: db.ticket('B-1'), adapters, code: { report: () => 'r' } });
  return { db, go, filed: () => db.children('O-1').filter(t => t.id !== 'B-1') };
}
const notes = (db, id) => db.entries(id, 'note').filter(n => n.key?.startsWith('skipped:'));

test('a part marked skipped on his answer files no ticket and writes one note on the ticket and its outcome with his words', async () => {
  const { db, go, filed } = setup({ part: PART, state: 'new', repo: 'pkg', skipped: { ticket: 'B-1', round: 1 } });
  const r1 = await go(); assert.equal(r1.state, "done", r1.error);
  assert.equal(filed().length, 0);
  for (const id of ['B-1', 'O-1']) {
    const n = notes(db, id);
    assert.equal(n.length, 1, id);
    assert.match(n[0].body.text, /registry publish\. do the rest/);
    assert.match(n[0].body.text, /publish the package/);
  }
});

test('the line that needs the skipped part reads skipped by the owner, never met', async () => {
  const { db, go } = setup({ part: PART, state: 'new', repo: 'pkg', skipped: { ticket: 'B-1', round: 1 } });
  await go();
  const l = db.lines('O-1').find(x => x.line === 2);
  assert.equal(l.settled.kind, 'skipped');
  assert.equal(l.settled.ticket, 'B-1');
  assert.match(l.evidence, /Skipped by the owner/);
  assert.equal(db.lines('O-1').find(x => x.line === 1).settled ?? null, null, 'another line is untouched');
});

test('a mark that names no answer leaves the part open for the review', async () => {
  for (const skipped of [{ ticket: 'B-1', round: 9 }, { ticket: 'X-9', round: 1 }, {}, 'yes']) {
    const { db, go, filed } = setup({ part: PART, state: 'new', repo: 'pkg', skipped });
    assert.equal((await go()).state, 'done');
    assert.equal(missingOf(db, 'B-1').missing.length, 1, JSON.stringify(skipped));
    assert.equal(filed().length, 0);
    assert.equal(notes(db, 'B-1').length, 0);
    assert.equal(db.lines('O-1').find(x => x.line === 2).settled ?? null, null);
  }
});

test('a mark that names an answer the engine decided leaves the part open for the review', async () => {
  const { db, go, filed } = setup({ part: PART, state: 'new', repo: 'pkg', skipped: { ticket: 'B-1', round: 1 } }, { engineDecided: true });
  assert.equal((await go()).state, 'done');
  assert.equal(missingOf(db, 'B-1').missing.length, 1);
  assert.equal(filed().length, 0);
  assert.equal(notes(db, 'O-1').length, 0);
});

test('the report and result schemas accept a skipped line and a skipped mark', async () => {
  const { validate } = await import('../src/schema.mjs');
  assert.deepEqual(validate('report', { lines: [{ line: 2, state: 'skipped', evidence: 'x' }] }).filter(e => /state/.test(e)), []);
  const bad = validate('result', { status: 'done', result: 'r', leftOut: [{ part: PART, state: 'new', repo: 'pkg', skipped: { ticket: 'B-1', round: 1 } }] });
  assert.deepEqual(bad.filter(e => /skipped/.test(e)), []);
});
