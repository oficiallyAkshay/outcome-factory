// `slots check --here-only` decides by the kind of job: a review reads the board data, which only this Mac has, so it is exempt by its kind;
// a report and an audit need nothing only this Mac has, so another place could host them and they are counted. Each counted run names its
// job, machine, step and cause on stderr.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { recordRoute, hereList, hereSkips, hereDetail } from '../src/route-order.mjs';
import { homeKey, farKey, cellsKey } from '../adapters/hosts.mjs';

const remote = { slots: 1, has: { here: [], other: [], cells: [] } };
const add = (db, job, id) => {
  db.upsertTicket({ id, source: 'test', job, repo: 'far' });
  assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job, lane: 'x', owner: 'me' }));
  db.setStep(`${id}#1`, `${job}/go`, 'running');
  recordRoute(db, { run: `${id}#1`, ticket: id, kind: 'start', took: homeKey(), could: [cellsKey(), farKey(), homeKey()] });
};

test('a review run is exempt by its kind; a report and an audit run are counted with job, machine, step and cause', () => {
  const db = open(':memory:');
  add(db, 'review', 'r1'); add(db, 'report', 'p1'); add(db, 'audit', 'a1');
  const list = hereList(db, 24, remote), by = Object.fromEntries(list.map(x => [x.job, x]));
  assert.equal(by.review.must, 'needs-board-data');
  assert.equal(by.report.must, undefined);
  assert.equal(by.audit.must, undefined);
  assert.equal(hereSkips(db, 24, remote), 2);
  for (const x of [by.report, by.audit]) {
    const d = hereDetail(x);
    assert.match(d, new RegExp(`job ${x.job}; machine ${homeKey()}; step ${x.job}/go; cause: `));
  }
  assert.match(hereDetail(by.review), /job review; .*exempt: needs-board-data/);
});

test('a run needing board-data is not counted unless another place holds it', () => {
  const db = open(':memory:');
  add(db, 'review', 'r1');
  assert.equal(hereSkips(db, 24, remote), 0);
  assert.equal(hereSkips(db, 24, { slots: 1, has: { here: [], other: ['board-data'], cells: [] } }), 1);
});
