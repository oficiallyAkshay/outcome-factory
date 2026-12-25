// The owner reads every picked finding whole: a choice's description and the evidence keep the full text (the page wraps it); only a
// short title is cut, at a word. An open pick question asked with the older cut text is stored again in full (owner, 2026-12-09: OSS-1637).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { pickQuestion, backfillPickLabels, clip } from '../src/picks.mjs';
import { ask } from '../src/questions.mjs';

const TEXT = `The package ships its templates from the wrong folder: ${'a long explanation of the fault '.repeat(12)}so templates/package/package.json is not found.`;

test('a pick keeps the finding\'s whole text in its evidence; the description is its plain sentences, never cut', () => {
  const q = pickQuestion([{ key: 'tpl', title: 'Templates path', problem: TEXT, text: TEXT, evidence: 'x' }]);
  assert.ok(q.evidence[0].endsWith(TEXT));
  assert.equal(q.picks[0].text, TEXT);
  const plain = pickQuestion([{ key: 'p', title: 'Templates path', plain: 'One long first sentence that is not cut. The fix moves the files. Then they are found.', text: TEXT }]);
  assert.equal(plain.choices[0].description, 'One long first sentence that is not cut. The fix moves the files. Then they are found.');
});

test('a short title is cut at a word, never inside one', () => {
  const sentence = `${'word '.repeat(10)}${'supercalifragilistic'.repeat(3)} and more words follow here to pass the limit.`;
  assert.equal(clip(sentence, 60), 'word word word word word word word word word word...');
  assert.equal(clip('short title', 60), 'short title');
});

test('an open pick question asked with cut descriptions is stored again from the picks\' own text, with no cut', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A-1', source: 't', job: 'build', intent: 'open' });
  const picks = [{ key: 'tpl', label: 'Templates path', title: 'Templates path', text: TEXT }];
  ask(db, 'A-1', { need: { kind: 'ticket' }, text: 'The audit found 1 thing. Pick the ones to fix; the review groups them into tickets. Or pick none.', multi: true, picks,
    choices: [{ label: 'Templates path', description: `${TEXT.slice(0, 297)}...` }, { label: 'None of these' }], suggestion: 'Templates path', evidence: ['Templates path: cut'] });
  assert.equal(backfillPickLabels(db), 1);
  assert.ok(!/\.\.\.$/.test(db.openQuestion('A-1').body.choices[0].description ?? ''));
  assert.ok(db.openQuestion('A-1').body.evidence[0].endsWith(TEXT));
  assert.equal(backfillPickLabels(db), 0, 'a second run changes nothing');
});
