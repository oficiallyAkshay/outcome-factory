import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';

const RUNBOOK = { id: 'audit', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
const finding = more => ({ key: 'footer-gap', title: 'The footer overlaps the text', problem: 'Impact: a line is hidden on a phone.', ...more });

function setup(...turns) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Look at the page', job: 'audit', intent: 'open' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'audit' });
  const dir = mkdtempSync(join(tmpdir(), 'pics-'));
  writeFileSync(join(dir, 'gap.png'), 'png bytes');
  const heard = [];
  const agent = { dir: async () => dir, run: async ({ instructions }) => { heard.push(instructions.join('\n')); const t = turns[Math.min(heard.length, turns.length) - 1]; if (t instanceof Error) throw t; return t; } };
  const go = () => runJob(db, { run: 'A#1', runbook: RUNBOOK, ticket: db.ticket('A'), adapters: { agent, tracker: local({ db }) }, code: {} });
  return { db, go, heard, dir };
}
const done = (...findings) => ({ status: 'done', result: 'found', findings });

test('a finding carries its picture into the pick question', async () => {
  const { db, go, heard } = setup(done(finding({ image: 'gap.png' })));
  assert.equal((await go()).state, 'waiting');
  const q = db.openQuestion('A').body;
  assert.equal(heard.length, 1);
  assert.equal(q.attachments[0].name, 'gap.png');
  assert.equal(q.choices[0].image, q.attachments[0].hash);
  assert.equal(Buffer.from(db.blob(q.choices[0].image).data).toString(), 'png bytes');
});

test('a seen finding with no picture is sent back to the agent once, then asked as it is', async () => {
  const { db, go, heard } = setup(done(finding()));
  assert.equal((await go()).state, 'waiting');
  assert.equal(heard.length, 2);
  assert.match(heard[1], /no picture: The footer overlaps the text/);
  assert.equal(db.openQuestion('A').body.picks.length, 1);
});

test('the picture the second pass takes is shown; a finding that cannot be seen is not sent back', async () => {
  const second = setup(done(finding()), done(finding({ image: 'gap.png' })));
  await second.go();
  assert.ok(second.db.openQuestion('A').body.choices[0].image);
  const hidden = setup(done(finding({ visible: false })));
  await hidden.go();
  assert.equal(hidden.heard.length, 1);
});

test('a second pass that fails or reports nothing never loses the findings', async () => {
  for (const turn of [new Error('agent stopped'), done()]) {
    const { db, go } = setup(done(finding()), turn);
    assert.equal((await go()).state, 'waiting');
    assert.equal(db.openQuestion('A').body.picks[0].key, 'footer-gap');
  }
});

test('a blocked pick keeps its several choices and draws the picture each names by path', async () => {
  const ask = Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which fixes?', multi: true, suggestion: 'Footer', evidence: ['e'], choices: [{ label: 'Footer', description: 'The page shows all lines.', image: 'gap.png' }] } });
  const { db, go } = setup(ask);
  await go();
  const q = db.openQuestion('A').body;
  assert.equal(q.multi, true);
  assert.equal(q.choices[0].image, q.attachments[0].hash);
});

test('the merge question keeps the pictures of an earlier run when the redo names none', async () => {
  const { db, go } = setup({ status: 'done', result: 'built', findings: [], attachments: ['gap.png'] });
  await go();
  db.startRun({ id: 'A#2', ticket: 'A', job: 'build' });
  db.setPr('A#2', 7);
  const { code } = builtins({ github: { armMerge: async () => 'armed' } });
  await assert.rejects(() => code['github.pr.arm']({ db, run: 'A#2', ticket: { ...db.ticket('A'), roles: ['owner-review'] }, outputs: {} }), e => e.question.attachments?.[0].name === 'gap.png');
});
