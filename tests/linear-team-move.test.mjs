// A ticket moved to another Linear team gets a new number; Linear keeps the old one in previousIdentifiers. The board keeps one
// ticket under the new number, never a second open row under the old one (live finding, 2026-12-18: one outcome showed twice).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const issue = (id, over = {}) => ({ id: 'uuid-moved', identifier: id, title: 'Parent: a small desktop app', sortOrder: -1, updatedAt: '2026-12-18T15:30:00.000Z',
  state: { name: 'Todo', type: 'unstarted' }, parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, ...over });
const BODY = '## Done when\n\n* It opens\n* It quits';

function board() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'AST-3020', source: 'linear', title: 'Parent: a small desktop app', body: BODY, blockers: ['AST-1'], job: 'review' });
  db.upsertTicket({ id: 'AST-3021', source: 'linear', title: 'Child', parent: 'AST-3020', outcome: 'AST-3020' });
  db.upsertTicket({ id: 'AST-3030', source: 'linear', title: 'Waits on it', blockers: ['AST-3020'] });
  db.addEntry({ ticket: 'AST-3020', kind: 'question', round: 1, body: { text: 'Which window size?' } });
  db.addEntry({ ticket: 'AST-3020', kind: 'answer', round: 1, body: { text: 'Small' } });
  db.startRun({ id: 'run-1', ticket: 'AST-3020', job: 'review', lane: null, owner: 'o' });
  db.judgeLines('AST-3020', 'run-1', [{ line: 1, state: 'met', value: 'opened', evidence: 'a run' }]);
  db.moveRun('run-1', ['running'], 'done');
  return db;
}
const fetchOf = nodes => async () => new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }), { status: 200 });

test('a pull that sees a known ticket under a new number leaves one ticket, with its lines, blockers and history under the new number', async () => {
  const db = board();
  const moved = issue('OSS-2706', { previousIdentifiers: ['AST-3020'], description: BODY, children: { nodes: [{ id: 'c' }] },
    inverseRelations: { nodes: [{ type: 'blocks', issue: { identifier: 'AST-1', state: { type: 'started' } } }] } });
  const t = linear({ apiKey: 'k', team: ['AST', 'OSS'], fetchImpl: fetchOf([moved]) });
  const evs = await t.pull(db);
  for (const ev of evs) db.upsertTicket({ ...ev.payload, source: 'linear' });
  assert.equal(db.ticket('AST-3020'), undefined, 'the old number is gone');
  const now = db.ticket('OSS-2706');
  assert.ok(now, 'the new number holds the ticket');
  assert.deepEqual(now.blockers, ['AST-1']);
  assert.deepEqual(db.lines('OSS-2706').map(l => [l.line, l.state]), [[1, 'met'], [2, 'open']], 'its lines and their verdicts');
  assert.equal(db.lines('AST-3020').length, 0);
  assert.deepEqual(db.entries('OSS-2706').filter(e => ['question', 'answer'].includes(e.kind)).map(e => e.kind), ['question', 'answer'], 'its history');
  assert.equal(db.runRecord('run-1').ticket, 'OSS-2706', 'its runs');
  assert.equal(db.ticket('AST-3021').parent, 'OSS-2706', 'its children follow');
  assert.equal(db.ticket('AST-3021').outcome, 'OSS-2706');
  assert.deepEqual(db.ticket('AST-3030').blockers, ['OSS-2706'], 'a ticket it blocks waits on the new number');
  assert.deepEqual(db.outcomes().map(o => o.id).filter(id => /3020|2706/.test(id)), ['OSS-2706'], 'one outcome');
});

test('a copy already stored under both numbers is folded into the new one at the next start', async () => {
  const db = board();
  db.upsertTicket({ id: 'OSS-2706', source: 'linear', title: 'Parent: a small desktop app', body: BODY, repo: 'app', job: 'review' });
  const moved = issue('OSS-2706', { previousIdentifiers: ['AST-3020'], description: BODY, children: { nodes: [{ id: 'c' }] } });
  const t = linear({ apiKey: 'k', team: ['AST', 'OSS'], fetchImpl: fetchOf([moved]) });
  await t.pull(db); // the first pull after a start reads the whole team
  assert.equal(db.ticket('AST-3020'), undefined, 'the old copy is gone');
  assert.equal(db.ticket('OSS-2706').repo, 'app', 'the new row keeps what the tracker said');
  assert.equal(db.lines('OSS-2706').find(l => l.line === 1).state, 'met', 'the old copy\'s verdicts win');
  assert.equal(db.runRecord('run-1').ticket, 'OSS-2706');
  assert.equal(db.tickets().filter(x => /3020|2706/.test(x.id)).length, 1, 'one card');
});
