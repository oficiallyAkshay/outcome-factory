// What changed in a file since the version the owner read (src/file-changes.mjs): the changes with the unchanged parts give the new
// file exactly, only the owner's answer or close marks a read, and the cases of a move, a table row, a first version and a rewrite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { ask, answer } from '../src/questions.mjs';
import { DOCUMENT_TYPE } from '../src/documents.mjs';
import { changesBetween, changedParts, partsOf } from '../src/file-changes.mjs';

const joined = r => r.parts.map(p => p.raw).join('');
const PAIRS = [
  ['# Pause mark\n\nWe add a mark to the board.\n\n## Steps\n\n- Draw the mark\n- Wire the switch\n\n## Risks\n\nThe mark may hide a card.\n',
    '# Pause mark\n\nWe add a mark to the board.\n\n## Steps\n\n- Draw the mark\n- Wire the switch\n- Test the switch\n\n## Risks\n\nThe mark may hide a card on a small screen.\n'],
  ['# Costs\n\n| Part | Days |\n|---|---|\n| Mark | 1 |\n| Switch | 2 |\n\nTotal is three days.\n',
    '# Costs\n\n| Part | Days |\n|---|---|\n| Mark | 1 |\n| Switch | 3 |\n\nTotal is four days.\n'],
  ['# Run\n\nStart it:\n\n```\nnpm start\nnpm test\n```\n\n- One\n- Two\n- Three\n',
    '# Run\r\n\r\nStart it:\r\n\r\n```\r\nnpm start\r\nnpm run check\r\n```\r\n\r\n- Three\r\n- One\r\n- Two\r\n'],
];

test('the changes with the unchanged parts give the new file exactly, for three version pairs', () => {
  for (const [old, now] of PAIRS) {
    const r = changesBetween(old, now);
    assert.equal(r.whole, null);
    assert.equal(joined(r), now);
    assert.ok(changedParts(r).length > 0 && changedParts(r).length < r.parts.length);
  }
  const [a, b] = changesBetween(...PAIRS[0]).parts.filter(p => p.status !== 'same');
  assert.deepEqual([a.status, a.text, a.heading], ['added', '- Test the switch', 'Pause mark > Steps']);
  assert.deepEqual([b.status, b.old, b.text, b.heading], ['changed', 'The mark may hide a card.', 'The mark may hide a card on a small screen.', 'Pause mark > Risks']);
});

test('a changed table row, a moved part, spaces and line ends alone, and a changed code line', () => {
  const t = changedParts(changesBetween(...PAIRS[1]));
  assert.deepEqual(t.filter(p => p.kind === 'row').map(p => [p.old, p.text]), [['| Switch | 2 |', '| Switch | 3 |']]);
  const c = changesBetween(...PAIRS[2]);
  assert.deepEqual(changedParts(c).map(p => [p.status, p.kind]), [['changed', 'code'], ['moved', 'item']], 'CRLF alone changes nothing; one item moved');
  assert.equal(c.removed.length, 0);
  const quiet = changesBetween('One  two\n\nThree\n', 'One two\n\n\nThree\n');
  assert.deepEqual([quiet.whole, changedParts(quiet), quiet.removed], [null, [], []]);
});

test('with no version read, or with more than half of the parts changed, the whole file is given and says which', () => {
  assert.deepEqual(changesBetween(null, '# A\n\ntext\n'), { whole: 'first', text: '# A\n\ntext\n' });
  const most = changesBetween('# A\n\none\n\ntwo\n\nthree\n', '# B\n\nfour\n\nfive\n\nsix\n');
  assert.equal(most.whole, 'most');
  assert.equal(most.text, '# B\n\nfour\n\nfive\n\nsix\n');
  assert.ok(partsOf('x').length === 1);
});

// The read record, through the routes.
const doc = (db, text) => ({ hash: db.putBlob(Buffer.from(text), DOCUMENT_TYPE), name: 'plan.md', type: DOCUMENT_TYPE, title: 'Plan' });
const WAYS = [{ label: 'Revise it', description: 'One more round.' }, { label: 'Keep it', description: 'Nothing is built.' }];
async function start(caller) {
  const db = open();
  db.upsertTicket({ id: 'A-1', source: 't' });
  db.upsertTicket({ id: 'B-1', source: 't' });
  const srv = createApi(db, { lanes: [], token: '', log: () => {}, caller }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const url = path => `http://127.0.0.1:${srv.address().port}${path}`;
  const post = (path, b) => fetch(url(path), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const put = (t, text) => ask(db, t, { need: { kind: 'ticket' }, text: 'Review the plan?', choices: WAYS, suggestion: WAYS[0].label, evidence: ['x'], attachments: [doc(db, text)] });
  const since = async t => (await (await fetch(url(`/api/questions?ticket=${t}&state=all`))).json()).map(q => q.attachments[0].since);
  return { db, srv, post, put, since };
}

test('the owner marks a read by answering or by closing the card; a second look still shows the changes; another ticket is another file', async () => {
  const s = await start(async () => null);
  try {
    s.put('A-1', '# P\n\none\n\ntwo\n');
    assert.deepEqual(await s.since('A-1'), [{ whole: 'first' }]);
    assert.equal((await s.post('/api/tickets/A-1/answer', { round: 1, choice: 'Revise it' })).status, 201);
    answer(s.db, 'A-1', { round: 1, choice: 'Revise it' }); // the controller writes the answer entry from the event
    s.put('A-1', '# P\n\none\n\ntwo\n\nthree\n');
    s.put('B-1', '# P\n\nunrelated\n');
    const [, v2] = await s.since('A-1');
    assert.deepEqual([v2.from, v2.changes.map(c => [c.status, c.text])], [1, [['added', 'three']]]);
    assert.deepEqual(await s.since('B-1'), [{ whole: 'first' }], 'the same name on another ticket is another file');
    assert.equal((await s.post('/api/tickets/A-1/files/read', { round: 2, name: 'plan.md' })).status, 200);
    assert.equal((await s.post('/api/tickets/A-1/files/read', { round: 2, name: 'plan.md' })).status, 200);
    answer(s.db, 'A-1', { round: 2, choice: 'Revise it' });
    s.put('A-1', '# P\n\none\n\ntwo\n\nthree\n\nfour\n');
    const all = await s.since('A-1');
    assert.deepEqual([all[2].from, all[2].changes.map(c => c.text)], [2, ['four']]);
    assert.deepEqual([all[1].from, all[1].changes.map(c => c.text)], [1, ['three']], 'a second look at v2 still compares with v1, not with itself');
  } finally { s.srv.close(); }
});

test('an answer or a close by the supervisor, a build or the chat marks no version as read', async () => {
  const s = await start(async () => ({ run: 'run-42', by: 'process' }));
  try {
    s.put('A-1', '# P\n\none\n');
    assert.equal((await s.post('/api/tickets/A-1/answer', { round: 1, choice: 'Revise it' })).status, 403);
    assert.equal((await s.post('/api/tickets/A-1/files/read', { round: 1, name: 'plan.md' })).status, 403);
    answer(s.db, 'A-1', { round: 1, choice: 'Revise it' });
    s.put('A-1', '# P\n\none\n\ntwo\n');
    assert.deepEqual(await s.since('A-1'), [{ whole: 'first' }, { whole: 'first' }], 'nothing was read, so v2 is given whole');
    assert.equal(s.db.kv('file-read:A-1:plan.md'), null);
  } finally { s.srv.close(); }
});
