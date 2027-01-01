// `slots check --here-only` cause: a proof check whose open lines are all read on the engine machine judges a reading only that machine
// holds, so it runs there and is not counted. A check with any line read elsewhere or anywhere stays counted (another place could host it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { recordRoute, hereList, hereSkips, hereCounted } from '../src/route-order.mjs';
import { homeKey, farKey, cellsKey } from '../adapters/hosts.mjs';

const remote = { slots: 1, has: { here: [], other: ['board-data'], cells: [] } };
const proof = readOn => ({ target: { comparison: '<=', number: 0 }, window: null, trigger: { type: 'clock', every: 10, unit: 'minutes' }, source: { type: 'command', command: 'echo 0', select: 'number' }, readOn });
const add = (db, id, readOns) => {
  db.upsertTicket({ id, source: 'test', job: 'review', intent: 'open', title: 'Goal', body: `## Done when\n${readOns.map((_, i) => `- Line ${i + 1} holds [k${i}]`).join('\n')}\n` });
  readOns.forEach((r, i) => db.setTypedProof(id, i + 1, proof(r)));
  assert.ok(db.startRun({ id: `${id}#proof-1`, ticket: id, job: 'proof-check', lane: 'x', owner: 'me' }));
  db.setStep(`${id}#proof-1`, 'proof-check/why', 'running');
  recordRoute(db, { run: `${id}#proof-1`, ticket: id, kind: 'start', took: homeKey(), could: [cellsKey(), farKey(), homeKey()] });
};

test('a proof check of lines all read on the engine machine is exempt; one with a line read anywhere or on another machine is counted', () => {
  const db = open(':memory:');
  add(db, 'e1', ['engine Mac', 'engine Mac']);
  add(db, 'm1', ['engine Mac', 'anywhere']);
  add(db, 'o1', ['other Mac']);
  const by = Object.fromEntries(hereList(db, 24, remote).map(x => [x.ticket, x]));
  assert.equal(by.e1.must, 'reads-engine-machine');
  assert.equal(by.m1.must, undefined);
  assert.equal(by.o1.must, undefined);
  assert.equal(hereSkips(db, 24, remote), 2);
  assert.deepEqual(hereCounted(Object.values(by)).map(x => x.run).sort(), ['m1#proof-1', 'o1#proof-1']);
});

test('a met line no longer counts toward where the check reads', () => {
  const db = open(':memory:');
  add(db, 'e2', ['engine Mac', 'anywhere']);
  db.judgeLines('e2', null, [{ line: 2, state: 'met', value: '0', evidence: 'read' }]);
  assert.equal(hereList(db, 24, remote)[0].must, 'reads-engine-machine');
});
