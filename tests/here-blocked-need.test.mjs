// A run that came to this Mac after a remote attempt ended blocked on a need only this Mac has is not counted by `slots check --here-only`;
// a run whose remote place has the need, or whose attempt named another need, is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { failPlace } from '../adapters/agent/cells.mjs';
import { recordRoute, hereList, hereSkips, hereLine } from '../src/route-order.mjs';
import { homeKey, farKey } from '../adapters/hosts.mjs';

const setup = (t, needs, remote, held) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-need-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = open(join(dir, 'work.db'));
  t.after(() => db.close());
  db.upsertTicket({ id: 'p1', source: 'test', job: 'build', repo: 'far' });
  assert.ok(db.startRun({ id: 'p1#1', ticket: 'p1', job: 'build', lane: 'x', owner: 'me' }));
  db.setStep('p1#1', 'build/make', 'running');
  failPlace(db, 'p1#1', 'blocked: needs more', remote, { at: 'other', needs });
  recordRoute(db, { run: 'p1#1', ticket: 'p1', kind: 'start', took: homeKey(), could: [farKey(), homeKey()] });
  return db;
};
const remote = { slots: 1, has: { here: [], other: [], cells: [] } };

for (const need of ['long-run', 'engine', 'desktop-app', 'signed-in-browser']) {
  test(`a run blocked remotely on ${need} is not counted and says why`, t => {
    const db = setup(t, [need], remote);
    assert.equal(hereSkips(db, 24, remote), 0);
    assert.equal(hereSkips(db, 24), 0);
    const [x] = hereList(db, 24, remote);
    assert.equal(x.must, `needs-${need}`);
    assert.match(hereLine(x), /p1 build\/make start at .*not counted \(needs-/);
  });
}

test('a run whose remote place has the need is still counted, with its cause', t => {
  const has = { here: [], other: ['long-run'], cells: [] };
  const db = setup(t, ['long-run'], { slots: 1, has });
  assert.equal(hereSkips(db, 24, { slots: 1, has }), 1);
  assert.match(hereLine(hereList(db, 24, { slots: 1, has })[0]), /p1 build\/make start at .*could host it \(/);
});

test('a run blocked on a need other than those of this Mac is still counted', t => {
  const db = setup(t, ['mac'], remote);
  assert.equal(hereSkips(db, 24, remote), 1);
});
