// A step that needs a later outcome is filed there, not under the earlier one (2026-12-19). The shape: outcome L
// already waits on outcome G, and G's review files a ticket blocked by L-1, a ticket under L. Filed under G, the two outcomes wait
// on each other. The review is sent back once; on the second miss the engine files the ticket under L and moves its line there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { draftProblems } from '../scripts/check-filing.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };

function world(agent, home = null) {
  const db = open(':memory:');
  const adapters = { tracker: local({ db }), agent: { run: a => agent(db, a) }, ...(home ? { home } : {}) };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 4 }], slots: 4, runbooks: { review: REVIEW, build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] } }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- Site ships the new page\n      Only the later delivery makes it true.\n- Old page stays\n      Nothing breaks.' });
  db.upsertTicket({ id: 'L', source: 's', job: 'review', intent: 'open', blockers: ['G'], body: '## Done when\n- Delivery is made\n      The later outcome makes it.' });
  db.upsertTicket({ id: 'L-1', source: 's', job: 'build', parent: 'L', intent: 'open', line: 1 });
  // Fully filed: finished session tickets serve G's lines, so its review is the one after the build (the engine writes no first tickets).
  for (const line of [1, 2]) db.upsertTicket({ id: `G-S${line}`, source: 's', job: 'build', parent: 'G', intent: 'closed', repo: 'r', line, title: `Build line ${line}` });
  return { db, c };
}
const review = extra => ({ status: 'done', result: 'line 1 needs the later delivery', verdict: 'more',
  lines: [{ line: 1, result: 'not met', value: 'none', evidence: 'no page' }, { line: 2, result: 'not met', value: 'none', evidence: 'no check', waits: [1] }],
  tickets: [{ title: 'Ship the new page', body: 'Done when\n- it is live', line: 1, repo: 'r', blockedBy: ['L-1'], ...extra }] });
// The filed work's agent blocks, so it stays open and the outcome does not review again.
const hold = { status: 'blocked', result: 'Which way?', choices: [{ label: 'A', description: 'a' }], suggestion: 'A', evidence: 'e' };
const later = db => db.children('L').find(k => k.id !== 'L-1');

test('a ticket blocked by a later outcome that waits on this one is sent back, then filed there with its line', async () => {
  const { db, c } = world((db, { ticket }) => (ticket.id === 'G' ? review() : hold));
  await c.tick(); await c.settle();
  await c.tick(); await c.settle(); // the redo gives the same answer: the second miss
  const said = db.entries('G', 'instruction').map(e => e.body.text).filter(Boolean);
  assert.equal(said.length, 1, 'sent back once');
  assert.match(said[0], /Ticket 1 \("Ship the new page"\) waits on work of L, and L already waits on this outcome/);
  assert.equal(db.children('G').filter(k => k.kind !== 'gate' && !k.id.startsWith('G-S')).length, 0, 'nothing filed under the earlier outcome');
  const t = later(db);
  assert.ok(t, 'filed under the later outcome');
  assert.deepEqual(t.blockers, ['L-1'], 'it keeps its wait: inside one outcome it rings nothing');
  assert.deepEqual(db.lines('L').map(l => l.text), ['Delivery is made', 'Site ships the new page'], 'the line moved to the later outcome');
  assert.equal(t.line, 2, 'the ticket serves the moved line');
  assert.deepEqual(db.lines('G').map(l => l.text), ['Old page stays'], 'the line left the earlier outcome');
  assert.equal(db.entries('G', 'finding').length + db.entries(t.id, 'finding').length, 0, 'no link was dropped');
  assert.equal(db.openQuestion('G'), null, 'nothing reaches the owner');
  assert.match(db.entries('G', 'note').map(e => e.body.text).join('\n'), new RegExp(`Filed ${t.id} under L`));
});

test('a review that names the later outcome on the re-ask files there with one send-back', async () => {
  let n = 0;
  const { db, c } = world((db, { ticket }) => (ticket.id === 'G' ? review(n++ ? { outcome: 'L' } : {}) : hold));
  await c.tick(); await c.settle();
  await c.tick(); await c.settle();
  assert.equal(db.entries('G', 'instruction').filter(e => e.body.text).length, 1);
  assert.ok(later(db));
  assert.deepEqual(db.lines('G').map(l => l.text), ['Old page stays']);
});

test('a blocker in an outcome that does not wait on this one files here as before', async () => {
  const { db, c } = world((db, { ticket }) => (ticket.id === 'G' ? review() : hold));
  db.upsertTicket({ id: 'L', source: 's', blockers: [] });
  await c.tick(); await c.settle();
  assert.equal(db.entries('G', 'instruction').filter(e => e.body.text).length, 0);
  const mine = db.children('G').filter(k => k.kind !== 'gate' && !k.id.startsWith('G-S'));
  assert.equal(mine.length, 1);
  assert.deepEqual(mine[0].blockers, [], 'the link crosses two outcomes: it is not made card to card');
  assert.ok(db.ticket('G').blockers.includes('L'), 'the outcome link is on in its place');
  assert.equal(db.lines('G').length, 2);
});

test('the draft check flags a Done-when line only a later outcome could meet', () => {
  const draft = '## Done when\n- Page is live\n      OSS-12 ships it first.\n- Data is read\n      It holds once the later outcome ships its feed.\n- Hash is checked\n      The SHA-256 of the file matches.';
  const found = draftProblems(draft);
  assert.deepEqual(found.filter(f => /later outcome's ticket/.test(f)).map(f => f.match(/line (\d)/)[1]), ['1', '2']);
  const script = fileURLToPath(new URL('../scripts/check-filing.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, '--draft', '-'], { input: draft, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /draft: line 1 only a later outcome's ticket could meet \("OSS-12"\)/);
});

test('a review ticket that needs a ticket of another outcome, with no loop, is filed here and the outcomes are linked', async () => {
  const { db, c } = world((db, { ticket }) => (ticket.id === 'G' ? review({ blockedBy: ['H-1'] }) : hold));
  db.upsertTicket({ id: 'H', source: 's', job: 'review', intent: 'open', body: '## Done when\n- Other work\n      Another outcome.' });
  db.upsertTicket({ id: 'H-1', source: 's', job: 'build', parent: 'H', intent: 'open', line: 1 });
  await c.tick(); await c.settle();
  const [t] = db.children('G').filter(k => k.kind !== 'gate');
  assert.ok(t, 'filed under this outcome');
  assert.deepEqual(t.blockers, [], 'no ticket link across outcomes');
  assert.deepEqual(db.ticket('G').blockers, ['H'], 'the whole outcome waits on the other');
});

test('a review ticket that needs a nit of the fix outcome moves the nit here, and no outcome link is made', async () => {
  const { db, c } = world((db, { ticket }) => (ticket.id === 'G' ? review({ blockedBy: ['H-1'] }) : hold), 'H');
  db.upsertTicket({ id: 'H', source: 's', job: 'review', intent: 'open', body: '## Done when\n- Nits are fixed\n      Small fixes.' });
  db.upsertTicket({ id: 'H-1', source: 's', job: 'build', parent: 'H', intent: 'open', line: 1 });
  await c.tick(); await c.settle();
  const [t] = db.children('G').filter(k => k.kind !== 'gate' && k.id !== 'H-1' && !k.id.startsWith('G-S'));
  assert.ok(t, 'filed under this outcome');
  assert.deepEqual(t.blockers, ['H-1'], 'a plain ticket link');
  assert.equal(db.ticket('H-1').parent, 'G', 'the nit moved here');
  assert.deepEqual(db.ticket('G').blockers ?? [], [], 'no outcome link to the fix outcome');
  assert.deepEqual(db.ticket('H').blockers ?? [], []);
});
