// A late proof line has one heal ticket for each line and source, opened again instead of filed again, joined by another outcome
// only on the same source. Its brief holds the engine's record of the line's last proof check (src/proof-look.mjs noteLook).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { proofLooks } from '../src/proof-watch.mjs';
import { noteLook } from '../src/proof-look.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { filed } from './fixtures/filed.mjs';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, T0 = Date.UTC(2026, 11, 20, 15);
const LINE = (source, every = '1 hours') => `- Post 20 has 3 readings [post-reads]\n  Proof: Reach >= 3; ${source}; Clock every ${every}`;
const BODY = `## Done when\n${LINE('desk GET /api/proof/readings')}\n- Ship the editor`;
const fixes = (db, id = 'G') => db.children(id).filter(c => /^Fix:/.test(c.title));

function world(body = BODY) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Desk goal', body });
  filed(db, 'G');
  db.judgeLines('G', 'r0', [{ line: 1, state: 'wait', next: T0, value: '0', method: 'desk' }, { line: 2, state: 'wait', next: T0 + DAY, value: 'no', method: 'look' }]);
  return { db, clock, adapters: { tracker: local({ db }) } };
}

test('a second gap of a line while its heal ticket is closed opens that ticket again and files none; its brief holds the engine record', async () => {
  const { db, clock, adapters } = world();
  await proofLooks(db, adapters);
  clock.now = T0 + HOUR + 13 * MIN;
  noteLook(db, 'G', db.lines('G')[0], { at: clock.now, result: 'no answer the engine could read', refusals: ['the answer is not JSON'] });
  await proofLooks(db, adapters);
  const [heal] = fixes(db);
  assert.ok(heal, 'the gap files a heal ticket');
  assert.match(heal.body, /last proof look: 2026-12-20 16:13 UTC, no answer the engine could read; its answer was refused 1 time/);
  assert.match(heal.body, /Open owner question on G: none/);
  db.upsertTicket({ id: heal.id, source: db.ticket(heal.id).source, intent: 'closed' });
  // A reading ends the gap; a later gap of the same line and source opens the closed ticket again.
  db.addCheckIns('G', 1, [{ value: 1, made: T0 + 2 * HOUR }]);
  clock.now = T0 + 2 * HOUR;
  await proofLooks(db, adapters);
  clock.now = T0 + 3 * HOUR + 13 * MIN;
  await proofLooks(db, adapters);
  assert.equal(fixes(db).length, 1, 'no second ticket is filed');
  assert.notEqual(db.ticket(heal.id).stage, 'done', 'the heal ticket opens again');
  assert.match(db.entries(heal.id, 'finding').map(e => e.body.text).join('\n'), /opens again: the line is late again/);
});

test('a gap at the same time in another outcome with another source does not join its heal ticket', async () => {
  const { db, clock, adapters } = world();
  db.upsertTicket({ id: 'N', source: 's', job: 'review', intent: 'open', title: 'Errands goal', body: `## Done when\n${LINE('errands event log')}` });
  db.judgeLines('N', 'r0', [{ line: 1, state: 'wait', next: T0, value: '0', method: 'log' }]);
  await proofLooks(db, adapters);
  clock.now = T0 + HOUR + 13 * MIN;
  await proofLooks(db, adapters);
  assert.equal(fixes(db, 'G').length, 1);
  assert.equal(fixes(db, 'N').length, 1, 'each source has its own heal ticket');
  assert.notEqual(fixes(db, 'G')[0].id, fixes(db, 'N')[0].id);
  // The same source in a third outcome joins.
  db.upsertTicket({ id: 'H', source: 's', job: 'review', intent: 'open', title: 'Desk two', body: `## Done when\n${LINE('desk GET /api/proof/readings')}` });
  db.judgeLines('H', 'r0', [{ line: 1, state: 'wait', next: T0 + HOUR, value: '0', method: 'desk' }]);
  await proofLooks(db, adapters);
  clock.now = T0 + 2 * HOUR + 30 * MIN;
  await proofLooks(db, adapters);
  assert.equal(db.lines('H')[0].mark.state, 'late');
  assert.equal(fixes(db, 'H').length, 0, 'the same source joins the open ticket');
  assert.ok(db.entries('H', 'note').some(e => e.body.text.includes(`waits on ${fixes(db, 'G')[0].id}`)));
});

