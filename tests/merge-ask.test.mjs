// "Merge it?" is asked only for a new look he has not approved, and its body says what he decides (OSS-5837).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { ask, answer, approvedLook } from '../src/questions.mjs';
import { mergeBody } from '../src/merge-ask.mjs';
import { local } from '../adapters/tracker/local.mjs';

const PIC_BYTES = Buffer.from('refs picture bytes');
const PIC = { name: 'refs.png', hash: createHash('sha256').update(PIC_BYTES).digest('hex'), type: 'image/png' }; // stored in each world: a question names only a file the engine holds
const world = ({ roles = ['owner-review'], files = ['web/cards.html', 'src/engine.mjs'] } = {}) => {
  const db = open(':memory:');
  db.putBlob(PIC_BYTES, 'image/png');
  db.upsertTicket({ id: 'T', source: 's', title: 'Are these good references to learn from?', intent: 'open', roles });
  db.startRun({ id: 'r', ticket: 'T', job: 'build' });
  db.setPr('r', 7);
  const { code } = builtins({ tracker: local({ db }), github: { files: async () => files } });
  const arm = outputs => code['github.pr.arm']({ db, run: 'r', ticket: db.ticket('T'), outputs });
  return { db, arm };
};
// The record of the ticket that asked a third time: two clear approvals of a question that showed its pictures.
const approve = db => {
  for (const [choice, text] of [['Learn from all of them', 'Are these good references to learn from?'], ['Yes, learn from Magma too', 'Is Magma a good reference too?']]) {
    ask(db, 'T', { need: { kind: 'ticket' }, text, choices: [{ label: 'Learn from all of them' }, { label: 'Yes, learn from Magma too' }, { label: 'None of them' }], suggestion: choice, evidence: ['e'], attachments: [PIC] });
    answer(db, 'T', { round: db.openQuestion('T').round, choice });
  }
};
const made = { make: { result: 'The reference page lists Magma.', note: 'The page shows one more card.', attachments: ['refs.png'] } };

test('a replay of a ticket whose pictured question he approved twice asks no merge question', async () => {
  const { db, arm } = world();
  approve(db);
  assert.deepEqual(approvedLook(db, 'T')?.pictures, ['refs.png']);
  assert.equal(await arm(made), null);
  assert.equal(db.openQuestion('T'), null);
  assert.equal(db.entries('T', 'note').filter(e => e.key === 'look-approved:T:7').length, 1);
});

test('a ticket with the owner-review role and no picture merges with a note and no question', async () => {
  const { db, arm } = world();
  assert.equal(await arm({ make: { result: 'Code and tests changed.' } }), null);
  assert.equal(db.openQuestion('T'), null);
  assert.match(db.entries('T', 'note').find(e => e.key === 'no-look:T:7').body.text, /names no picture of a new look/);
});

test('a look that changed after his approval still asks, with the new picture and a body that names the page and the change', async () => {
  const { db, arm } = world();
  approve(db);
  await assert.rejects(() => arm({ make: { ...made.make, attachments: ['refs.png', 'after.png'] } }), e => {
    const q = e.question;
    assert.equal(q.approval, 'merge:T:7');
    assert.match(q.body, /changes cards\.html/);
    assert.match(q.body, /What changes: The reference page lists Magma\./);
    assert.match(q.body, /What you see different: The page shows one more card\./);
    assert.notEqual(q.body, 'Are these good references to learn from?');
    return e.blocked;
  });
});

test('the engine refuses a merge question whose body is only the ticket title', async () => {
  const { arm } = world();
  await assert.rejects(() => arm({ make: { result: 'Are these good references to learn from?', attachments: ['after.png'] } }), e => !e.blocked && /does not say in words what changes/.test(e.reask));
  assert.deepEqual(mergeBody({ title: 'Same', pages: [], outputs: { m: { result: 'Same' } }, n: 3 }).faults.length, 1);
});

test('a no to a merge still goes back, and a refusal is no approval', async () => {
  const { db, arm } = world();
  ask(db, 'T', { need: { kind: 'ticket' }, text: 'Which look?', choices: [{ label: 'Keep it' }, { label: 'Do not keep it' }], suggestion: 'Keep it', evidence: ['e'], attachments: [PIC] });
  answer(db, 'T', { round: 1, choice: 'Do not keep it' });
  assert.equal(approvedLook(db, 'T'), null);
  await assert.rejects(() => arm(made), e => e.blocked && e.question.approval === 'merge:T:7');
});
