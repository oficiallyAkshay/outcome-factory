// A Done-when verdict has one spelling: "result" (met, wait or not met). The old boolean "met" is named by no prompt or schema,
// (the list "met" of a build's result, its account of the items it met, is another field)
// a review that gives only it is asked again, and the result schema refuses any other line result. No stored record holds the
// boolean any more, so the open-time rewrite of it is gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { SCHEMAS, validate } from '../src/schema.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const BODY = 'Ship it.\n\n## Done when\n- [ ] The page loads\n- [ ] The log is clean';

test('no prompt or schema the engine gives an agent names a boolean met', () => {
  assert.equal(SCHEMAS.result.properties.lines.items.properties.met, undefined);
  const texts = ['schemas/result.json', ...readdirSync(join(root, 'template/index')).map(f => `template/index/${f}`)];
  for (const f of texts) assert.doesNotMatch(readFileSync(join(root, f), 'utf8'), /"met"\s*:\s*(true|false|\{(?!"type":"array"))/, f);
});

test('a review that gives "met" and no "result" is asked again, and writes no line', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: BODY });
  db.raw.prepare("UPDATE lines SET proof=NULL WHERE outcome='G'").run(); // old data: only a line with no proof is judged by a review
  const review = { verdict: 'met', lines: [{ line: 1, met: true }, { line: 2, met: true }] };
  const apply = builtins({}).code['outcome.apply'];
  await assert.rejects(apply({ db, run: 'r1', ticket: db.ticket('G'), outputs: { review }, step: {} }),
    e => !!e.reask && /line entry 1 \(line 1\) has no "result"/.test(e.message));
  assert.deepEqual(db.lines('G').map(l => l.state), ['open', 'open']);
});

test('the result schema takes only met, wait or not met as a line result', () => {
  for (const result of ['met', 'wait', 'not met']) assert.deepEqual(validate('result', { status: 'done', lines: [{ line: 1, result }] }), [], result);
  for (const result of [true, false, 'yes', 'Met']) {
    const errors = validate('result', { status: 'done', lines: [{ line: 1, result }] });
    assert.deepEqual(errors.map(e => e.path), ['$.lines[0].result'], String(result));
    assert.match(errors[0].message, /not one of/);
  }
});

test('opening a database no longer scans stored steps for the old met boolean', () => {
  const db = open(':memory:');
  db.setStep('G#1', 'review', 'done', { status: 'done', lines: [{ line: 1, met: true }] });
  assert.deepEqual(db.runSteps('G#1')[0].output.lines, [{ line: 1, met: true }], 'a write keeps what it was given; no rewrite runs');
  db.close();
  assert.doesNotMatch(readFileSync(join(root, 'src/db.mjs'), 'utf8'), /verdictResults/);
});

test('a result with a null conflict is valid: the agent gives null when its step had none', () => {
  assert.deepEqual(validate('result', { status: 'done', result: 'ok', commit: null, conflict: null }), []);
  assert.deepEqual(validate('result', { status: 'failed', result: 'x', conflict: 'a.txt, branch b' }), []);
  assert.deepEqual(validate('result', { status: 'done', result: 'ok', conflict: 3 }).map(e => e.path), ['$.conflict']);
});
