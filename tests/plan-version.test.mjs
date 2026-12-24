// A plan is versioned each time it is attached to a question: the approval names the version, and the build tickets filed from
// that approval say which version they follow and link its file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, answer } from '../src/questions.mjs';
import { fileTree } from '../src/outcome-file.mjs';
import { createApi } from '../src/api.mjs';
import { DOCUMENT_TYPE } from '../src/documents.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

const WAYS = [
  { label: 'Approve and build', description: 'About 2 days; the pause mark ships.' },
  { label: 'Revise the plan', description: 'One more plan round, about an hour.' },
  { label: 'Keep the report, build nothing', description: 'No work; nothing changes.' }];
const doc = (db, text, name = 'plan.md') => ({ hash: db.putBlob(Buffer.from(text), DOCUMENT_TYPE), name, type: DOCUMENT_TYPE, title: 'Pause mark' });
const plan = { title: 'Build the pause mark', goal: 'g', lines: ['It pauses'], children: [{ title: 'Add the mark', body: 'Do it.', done: ['The mark shows'], repo: 'r' }] };
const setup = () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'P', source: 'local', title: 'Plan the pause mark', job: 'review', intent: 'open' });
  return db;
};
const asked = (db, attachments, extra = {}) => ask(db, 'P', { need: { kind: 'ticket' }, text: 'Approve the plan?', choices: WAYS, suggestion: WAYS[0].label, evidence: ['three clean rounds'], attachments, ...extra });

test('a revised plan asks as v2 by name, and its build tickets say v2 and link that file', async () => {
  const db = setup();
  asked(db, [doc(db, '# Pause mark\none\n')]);
  const one = db.openQuestion('P').body;
  assert.equal(one.attachments[0].version, 1);
  assert.match(one.text, /plan\.md v1/);
  answer(db, 'P', { round: 1, choice: WAYS[1].label });

  const v2 = doc(db, '# Pause mark\ntwo\n');
  asked(db, [v2, doc(db, 'minor: keep the old key\n', 'plan.build-notes.md')], { change: 'Adds the competing directions' });
  const q = db.openQuestion('P').body;
  assert.match(q.text, /plan\.md v2/);
  assert.equal(q.choices[0].label, 'Approve and build (plan.md v2)');
  assert.equal(q.suggestion, 'Approve and build (plan.md v2)');
  assert.equal(q.choices[1].label, 'Revise the plan', 'only the approve choice is renamed');
  assert.deepEqual([q.attachments[0].version, q.attachments[0].change, q.attachments[0].date.length], [2, 'Adds the competing directions', 10]);
  assert.deepEqual([q.attachments[1].notes, q.attachments[1].plan, q.attachments[1].version], [true, 'plan.md', 2], 'build notes carry the plan version, no series of their own');

  answer(db, 'P', { round: 2, choice: q.choices[0].label });
  const tracker = local({ db });
  const filed = await fileTree(db, { tracker }, {}, { key: 'k', parent: 'P', source: 'P', plan, screened: true });
  for (const id of filed.all) {
    const body = db.ticket(id).body;
    assert.match(body, /^Follows plan plan\.md v2 \(\d{4}-\d{2}-\d{2}\): \/api\/blobs\//, id);
    assert.ok(body.includes(`/api/blobs/${v2.hash}?name=plan.md`), 'the ticket carries the v2 file');
  }

  const srv = createApi(db, {}).listen(0);
  await new Promise(r => srv.once('listening', r));
  try {
    const rows = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/questions?ticket=P`)).json();
    const [a1, a2] = rows.map(r => r.attachments[0]);
    assert.deepEqual([a1.version, a1.replaced, a1.change], [1, true, 'First version']);
    assert.deepEqual([a2.version, a2.replaced, a2.change], [2, false, 'Adds the competing directions']);
  } finally { srv.close(); }
});

test('the same bytes asked again keep their version, and a plan not approved puts no version on the tickets', async () => {
  const db = setup();
  const d = doc(db, '# Pause mark\none\n');
  asked(db, [d]);
  answer(db, 'P', { round: 1, choice: WAYS[1].label, text: 'Check the numbers once more.' });
  asked(db, [d]);
  assert.equal(db.openQuestion('P').body.attachments[0].version, 1);
  answer(db, 'P', { round: 2, choice: WAYS[2].label });
  const filed = await fileTree(db, { tracker: local({ db }) }, {}, { key: 'k', parent: 'P', source: 'P', plan, screened: true });
  for (const id of filed.all) assert.doesNotMatch(db.ticket(id).body ?? '', /Follows plan/);
});

test('a blocked agent says what changed in its plan in "change"', async () => {
  const cli = cliAgent({ output: 'text', run: async () => `RESULT: ${JSON.stringify({ status: 'blocked', result: 'Approve the plan?', change: 'Adds the competing directions', suggestion: 's', evidence: ['e'] })}` });
  await assert.rejects(cli.run({ index: null, ticket: { id: 'P' }, run: 'r', outputs: {}, instructions: [] }), e => e.question?.change === 'Adds the competing directions');
});
