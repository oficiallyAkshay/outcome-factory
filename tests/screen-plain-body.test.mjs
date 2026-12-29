// A stopped change is explained in plain words (what it does, why it needs a yes, what each answer does) with no code, path or rule
// name; its stopped lines are in the question's own `code` field, by file and in order, and a key-shaped line is never in either.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, answer, cleared, APPROVE } from '../src/questions.mjs';
import { approvalKey } from '../src/screen.mjs';

const board = () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'S', source: 'linear', job: 'build', outcome: 'S', repo: 'widgets' });
  return db;
};
const caught = f => { try { f(); } catch (e) { return e; } assert.fail('nothing was thrown'); };
const KEY = ['sk', 'x'.repeat(24)].join('-');
const stops = () => [{ rule: 'protected', lines: [
  { path: 'config/engine.json', sign: '+', text: '  "slots": 4,' },
  { path: 'config/engine.json', sign: '-', text: '  "slots": 2,' },
  { path: 'config/lanes.json', sign: '+', text: '  "lane": "main"', gone: true },
] }];

test('a protected stop says what the change does, why it needs his yes and that nothing private was found, with no code, path or rule name', () => {
  const q = caught(() => cleared(board(), 'S', stops())).question;
  assert.match(q.body, /touches 2 files: 2 lines added and 1 line removed\. It goes to widgets\./);
  assert.match(q.body, /holds the engine's settings, so a change to it needs your yes\. Nothing private was found\./);
  assert.match(q.body, /Send them: .*Take them out: .*Stop: /);
  assert.match(q.body, /3 lines in 2 files are in the app; 1 of them only in an earlier commit\./);
  for (const bad of ['config/', 'engine.json', 'slots', 'protected', 'outbound screen', '"lane"']) assert.ok(!q.body.includes(bad), `the text holds "${bad}"`);
});

test('the build\'s own summary is what the change does, and the stopped lines are never guessed at', () => {
  const db = board();
  assert.ok(db.startRun({ id: 'r-S', ticket: 'S', job: 'build', lane: 'main' }));
  db.setStep('r-S', 'build/make', 'done', { status: 'done', result: 'Raised the slot count for the main lane. Ran the lane tests.' });
  const q = caught(() => cleared(db, 'S', stops())).question;
  assert.match(q.body, /^Raised the slot count for the main lane\. Ran the lane tests\. It goes to widgets\./);
  assert.doesNotMatch(q.body, /touches/);
});

test('the question holds every stopped line whole, by file and in order, with its sign', () => {
  const q = caught(() => cleared(board(), 'S', stops())).question;
  assert.deepEqual(q.code, [
    { path: 'config/engine.json', lines: [{ sign: 'added', gone: false, text: '  "slots": 4,' }, { sign: 'removed', gone: false, text: '  "slots": 2,' }] },
    { path: 'config/lanes.json', lines: [{ sign: 'added', gone: true, text: '  "lane": "main"' }] },
  ]);
});

test('a key-shaped line is in neither the text nor the code field, and is marked hidden', () => {
  const lines = [{ path: 'config/a.json', sign: '+', text: `"token": "${KEY}"` }, { path: 'config/a.json', sign: '+', text: '"ok": true' }];
  const db = board();
  const q = caught(() => cleared(db, 'S', [{ rule: 'protected', lines }, { rule: 'secret', lines: [lines[0]] }])).question;
  assert.ok(!JSON.stringify(q).includes(KEY));
  assert.equal(q.code.length, 1);
  assert.equal(q.code[0].lines.filter(l => l.hidden).length, 2); // the key line, in the protected stop and in the secret stop
  assert.ok(q.code[0].lines.some(l => l.text === '"ok": true'));
  assert.ok(q.code[0].lines.every(l => l.hidden ? !('text' in l) : true));
});

test('a question stored in the old shape still reads and takes its answer', () => {
  const db = board();
  const key = approvalKey(stops());
  assert.ok(db.startRun({ id: 'r-S', ticket: 'S', job: 'build', lane: 'main' }));
  const round = ask(db, 'S', { need: { kind: 'ticket' }, text: 'Let this change go out?', body: 'The outbound screen stopped it: protected (3 lines).\nconfig/engine.json +x',
    choices: [{ label: 'Send them', description: 'd' }, { label: 'Take them out', description: 'd' }, { label: 'Stop', description: 'd' }], screen: key, class: 'security', suggestion: 'Take them out', evidence: 'protected (3 lines)' });
  const q = db.openQuestion('S');
  assert.equal(q.round, round);
  assert.equal(q.body.code, undefined);
  assert.ok(db.moveRun('r-S', ['running'], 'waiting'));
  assert.ok(answer(db, 'S', { round, choice: APPROVE }));
  assert.doesNotThrow(() => cleared(db, 'S', stops()));
});
