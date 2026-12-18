import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { ask, rewriteQuestion } from '../src/questions.mjs';
import { fileChild } from '../src/child.mjs';
import { local } from '../adapters/tracker/local.mjs';

test('a ticket filed under a ticket for his look is for his look too, and merges only after his yes', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'P', source: 's', title: 'Review', job: 'review', intent: 'open', roles: ['owner-review'] });
  const adapters = { tracker: local({ db }) };
  const id = await fileChild(db, adapters, 'P', { title: 'Change the page', job: 'build', key: 'k' });
  assert.deepEqual(db.ticket(id).roles, ['owner-review']);
  let armed = 0;
  const { code } = builtins({ ...adapters, github: { armMerge: async () => { armed++; return 'armed'; } } });
  db.startRun({ id: 'r', ticket: id, job: 'build' });
  db.setPr('r', 7);
  // With no picture of the change anywhere, the agent goes back once for one (owner, 2026-12-18); then the merge is asked.
  const arm = () => code['github.pr.arm']({ db, run: 'r', ticket: db.ticket(id), outputs: {} });
  await assert.rejects(arm, e => e.ownerKey === `look-pictures:${id}:7` && /no picture of it exists/.test(e.sendBack));
  db.addEntry({ ticket: id, kind: 'instruction', key: `look-pictures:${id}:7`, body: { text: 'sent' } });
  await assert.rejects(arm, e => e.blocked && e.question.choices.length === 2);
  assert.equal(armed, 0);
});

test('a question with no picks can be asked again as one choice for each item, with pictures', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'Q', source: 's', title: 'Q', intent: 'open' });
  const round = ask(db, 'Q', { text: 'Keep?', choices: ['Keep all'], suggestion: 'Keep all', evidence: ['e'] });
  rewriteQuestion(db, 'Q', { round, text: 'Which to keep?', multi: true, choices: [{ label: 'One', image: 'data:image/png;base64,AA' }, { label: 'Two' }], suggestion: 'One' });
  const view = db.questionView('Q', round);
  assert.equal(view.choices.length, 2);
  assert.equal(view.choices[0].image, 'data:image/png;base64,AA');
  assert.equal(view.multi, true);
});

test('the merge question and a choice with a picture are both stored', () => {
  const db = open(':memory:');
  for (const id of ['A', 'B']) db.upsertTicket({ id, source: 's', title: id, intent: 'open' });
  ask(db, 'A', { text: 'Merge this change?', choices: ['Merge it', 'Do not merge'], suggestion: 'Merge it', evidence: ['e'], approval: 'merge:A:7' });
  ask(db, 'B', { text: 'Which fixes?', multi: true, choices: [{ label: 'One', description: 'd', image: 'data:image/png;base64,AA' }], suggestion: 'One', evidence: ['e'] });
  assert.equal(db.openQuestion('A').body.approval, 'merge:A:7');
  assert.equal(db.openQuestion('B').body.choices[0].image, 'data:image/png;base64,AA');
});
