// A line names the lines it depends on in its After row: the engine stores them as its parents, refuses rows that make a
// cycle with the reason, and the API gives the tree of lines with each line's parents.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const line = (text, key, after) => ({ text, key, rows: after ? `After: ${after}` : null });

test('a line stores the parents its After row names', () => {
  const db = open();
  db.readLines('G', [line('Parse the rows', 'parse'), line('Store the samples', 'store'), line('Judge the proof', 'judge', 'parse, store')]);
  const [parse, store, judge] = db.lines('G');
  assert.equal(parse.after, null);
  assert.equal(store.after, null);
  assert.deepEqual(judge.after, ['parse', 'store']);
});

test('a 2-line and a 3-line cycle are refused with a reason', () => {
  const db = open();
  db.readLines('TWO', [line('One', 'a', 'b'), line('Two', 'b', 'a'), line('Three', 'c', 'a')]);
  const two = db.lines('TWO');
  assert.deepEqual(two[0].after, { reason: 'the After rows make a cycle: a after b after a' });
  assert.deepEqual(two[1].after, { reason: 'the After rows make a cycle: b after a after b' });
  assert.deepEqual(two[2].after, ['a'], 'a line that only follows the cycle is not in it');

  db.readLines('THREE', [line('One', 'a', 'c'), line('Two', 'b', 'a'), line('Three', 'c', 'b')]);
  const three = db.lines('THREE');
  assert.deepEqual(three.map(l => l.after.reason), [
    'the After rows make a cycle: a after c after b after a',
    'the After rows make a cycle: b after a after c after b',
    'the After rows make a cycle: c after b after a after c']);

  db.readLines('SELF', [line('One', 'a', 'a')]);
  assert.deepEqual(db.lines('SELF')[0].after, { reason: 'the After rows make a cycle: a after a' });
});

test('GET /api/outcomes/:id/lines gives the tree of lines with each line\'s parents', async () => {
  const db = open();
  db.upsertTicket({ id: 'G', source: 'local', title: 'goal', intent: 'open' });
  db.readLines('G', [line('Parse the rows', 'parse'), line('Store the samples', 'store', 'parse'), line('Judge the proof', 'judge', 'parse, store'),
    line('Loop one', 'x', 'y'), line('Loop two', 'y', 'x')]);
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const tree = await (await fetch(`${base}/api/outcomes/G/lines`)).json();
    assert.deepEqual(tree.map(({ line, key, parents, children }) => ({ line, key, parents, children })), [
      { line: 1, key: 'parse', parents: [], children: [2, 3] },
      { line: 2, key: 'store', parents: [1], children: [3] },
      { line: 3, key: 'judge', parents: [1, 2], children: [] },
      { line: 4, key: 'x', parents: [], children: [] },
      { line: 5, key: 'y', parents: [], children: [] }]);
    assert.equal(tree[0].text, 'Parse the rows');
    assert.equal(tree[0].reason, undefined);
    assert.equal(tree[3].reason, 'the After rows make a cycle: x after y after x');
    assert.equal((await fetch(`${base}/api/outcomes/NONE/lines`)).status, 404);
  } finally { srv.close(); }
});
