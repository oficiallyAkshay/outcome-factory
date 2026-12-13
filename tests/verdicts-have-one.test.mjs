// A Done-when verdict has one spelling: "result" (met, wait or not met). The old boolean "met" is named by no prompt or schema,
// a review that gives only it is asked again, and stored step results that hold it are converted once when the database opens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { SCHEMAS } from '../src/schema.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const BODY = 'Ship it.\n\n## Done when\n- [ ] The page loads\n- [ ] The log is clean';

test('no prompt or schema the engine gives an agent names a boolean met', () => {
  assert.equal(SCHEMAS.result.properties.lines.items.properties.met, undefined);
  const texts = ['schemas/result.json', ...readdirSync(join(root, 'template/index')).map(f => `template/index/${f}`)];
  for (const f of texts) assert.doesNotMatch(readFileSync(join(root, f), 'utf8'), /"met"\s*:\s*(true|false|\{)/, f);
});

test('a review that gives "met" and no "result" is asked again, and writes no line', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: BODY });
  const review = { verdict: 'met', lines: [{ line: 1, met: true }, { line: 2, met: true }] };
  const apply = builtins({}).code['outcome.apply'];
  await assert.rejects(apply({ db, run: 'r1', ticket: db.ticket('G'), outputs: { review }, step: {} }),
    e => !!e.reask && /line entry 1 \(line 1\) has no "result"/.test(e.message));
  assert.deepEqual(db.lines('G').map(l => l.state), ['open', 'open']);
});

test('stored step results with a met boolean are converted to result once, when the database opens', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'verdicts-')), 'of.db');
  let db = open(path);
  db.setStep('G#1', 'review', 'done', { status: 'done', verdict: 'more', lines: [{ line: 1, met: true, value: 'v' }, { line: 2, met: false }, { line: 3, result: 'wait' }] });
  db.setStep('G#1', 'build', 'done', { status: 'done', result: 'said "met": in its text' }); // no lines: left as it is
  db.close();
  // A database written before the conversion: no mark that it ran.
  const raw = new DatabaseSync(path);
  raw.exec(`DELETE FROM meta WHERE key='verdicts'`);
  raw.close();
  db = open(path);
  assert.deepEqual(db.runSteps('G#1')[0].output.lines, [{ line: 1, value: 'v', result: 'met' }, { line: 2, result: 'not met' }, { line: 3, result: 'wait' }]);
  assert.equal(db.runSteps('G#1')[1].output.result, 'said "met": in its text');
  db.close();
});

test('the conversion also rewrites a step of an ended run, and an ended run stays closed to writes after it', () => {
  // 0.32.5 stopped at start on the owner's board: most old review steps belong to ended runs, which a trigger keeps from changing.
  const path = join(mkdtempSync(join(tmpdir(), 'verdicts-')), 'of.db');
  let db = open(path);
  db.upsertTicket({ id: 'G', source: 't', title: 'g', intent: 'open' });
  db.startRun({ id: 'G#1', ticket: 'G', job: 'review' });
  db.setStep('G#1', 'review', 'done', { status: 'done', lines: [{ line: 1, met: true }] });
  db.moveRun('G#1', ['running'], 'done');
  db.close();
  const raw = new DatabaseSync(path);
  raw.exec(`DELETE FROM meta WHERE key='verdicts'`);
  assert.equal(raw.prepare(`SELECT state FROM runs WHERE id='G#1'`).get().state, 'done');
  raw.close();
  db = open(path);
  assert.deepEqual(db.runSteps('G#1')[0].output.lines, [{ line: 1, result: 'met' }]);
  db.close();
  const after = new DatabaseSync(path);
  assert.throws(() => after.exec(`UPDATE steps SET output='{}' WHERE run='G#1'`), /a step is written only while its run is open/);
  after.close();
});
