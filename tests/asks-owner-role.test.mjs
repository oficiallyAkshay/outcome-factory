// A ticket whose job ends by bringing the owner a choice carries the owner-review role, however it was filed: by the engine or by
// hand on the tracker. A ticket that does not ask him gets none (a design-options ticket was filed with no role on 2026-12-10).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { asksOwner } from '../src/roles.mjs';
import { fileChild } from '../src/child.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const design = { title: 'Design five ways to show which tickets are blocked', body: '## Change\n\nCome up with five clearly different ways.\n\nShow the owner all five as pictures and ask which to build. Build nothing.\n\n## Done when\n\n- [ ] The owner picked one' };
const plain = { title: 'A failed run asks "Try again" or "Drop it"', body: '## Change\n\nThe app asks where more than one fits. Ask the owner once about that status.\n\n## Done when\n\n- [ ] The run is kept' };
// Text about the rule (this kind of ticket's own text) is not an ask: the Today part and quoted examples are left out.
const about = { title: 'A ticket that ends by asking the owner is marked for his review', body: '## Today\n\nA ticket can say "show all five and ask which to build" and still carry no role.\n\n## Change\n\nSuch a ticket gets the owner-review role.' };

test('asksOwner reads the ask from a ticket\'s own text', () => {
  assert.equal(asksOwner(design), true);
  for (const t of [
    { title: 'Plan the pause mark and bring the owner three options' },
    { title: 'Logo: four options for the owner\'s pick' },
    { title: 'Draw three looks for the owner\'s pick' },
    { title: 'Fix it', body: 'Then ask the owner which findings to fix; file only the picked ones.' },
    { title: 'Look', body: 'Owner review: yes' },
  ]) assert.equal(asksOwner(t), true, t.title);
  for (const t of [plain, about, { title: 'A turned-down round never meets a line that waits for the owner\'s pick' }, { title: 'A hold that waited for his pick ends' }, { title: 'Never stay waiting for your pick' }, { title: 'Fix it', body: 'Never ask him again. Ask him for a key when the read fails.' }, { title: 'Fix', body: 'The findings wait for his pick on another ticket.' }, {}])
    assert.equal(asksOwner(t), false, t.title);
});

test('a design-options ticket the engine files carries the role with no extra step; a plain build ticket does not', async () => {
  const db = open(':memory:');
  const base = local({ db });
  const seen = [];
  const tracker = { ...base, create: t => { seen.push(t); return base.create(t); } };
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', repo: 'r' });
  const a = await fileChild(db, { tracker }, 'G', { key: 'a', ...design });
  const b = await fileChild(db, { tracker }, 'G', { key: 'b', ...plain });
  // Both are the engine's own filings, so each carries the engine mark too (src/child.mjs fileChild).
  assert.deepEqual(seen.map(t => t.roles ?? []), [['owner-review', 'engine'], ['engine']]);
  assert.deepEqual(db.ticket(a).roles, ['owner-review', 'engine']);
  assert.deepEqual(db.ticket(b).roles, ['engine']);
  assert.deepEqual(await tracker.roles(a), ['owner-review', 'engine']);
  assert.deepEqual(await tracker.roles(b), ['engine']);
});

// AST-3002's goal: the owner rules from a written finding. Text that only tells of an earlier ruling, or quotes one, is a build.
const ruling = { title: 'Investigate: do errands need DBOS?', body: '**Goal**\n\nThe owner rules keep or drop on DBOS for errands from one written finding. DBOS stays until he rules (owner, 2026-12-12).\n\n**Done when**\n\n* One finding in the repository holds the counts.\n* The finding goes to the owner as a ruling on this outcome.' };

test('a ticket whose goal is an owner ruling from a written finding asks the owner; one that tells of an earlier ruling does not', () => {
  assert.equal(asksOwner(ruling), true);
  for (const t of [
    { title: 'Look', body: 'The owner decides which to keep from the written finding.' },
    { title: 'Look', body: 'He rules on the store from a short report.' },
    { title: 'Look', body: '- [ ] The finding goes to him as a ruling.' },
    { title: 'Send the owner one review question with the full report and ways to apply it' },
  ]) assert.equal(asksOwner(t), true, t.body ?? t.title);
  for (const t of [
    { title: 'Drop DBOS', body: 'DBOS stays until he rules (owner, 2026-12-12).' },
    { title: 'Drop DBOS', body: 'The owner ruled drop on DBOS from the written finding (2026-12-12). Remove it.' },
    { title: 'Drop DBOS', body: 'Per the owner\'s ruling on the finding, remove DBOS.' },
    { title: 'Drop DBOS', body: 'His ruling said "The owner rules keep or drop on DBOS from one written finding" and he ruled drop.' },
    { title: 'A ticket whose goal says the owner rules from a written finding goes to him', body: 'Its goal said the owner rules keep or drop from one written finding. Match a goal that says the owner rules or decides from a finding.' },
    { title: 'Fix it', body: 'When the read fails, send him a question on Slack.' },
    { title: 'Drop DBOS', body: 'Build what the ruling says.\n\n> The owner rules keep or drop on DBOS from one written finding.' },
  ]) assert.equal(asksOwner(t), false, t.body);
});

test('a hand-filed ruling ticket gets the owner-review role when the engine stores it', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'R', source: 'linear', intent: 'open', repo: 'r', ...ruling });
  assert.deepEqual(db.ticket('R').roles, ['owner-review']);
});

const issue = (id, t, attachments = []) => ({ id: `u-${id}`, identifier: id, title: t.title, description: t.body, sortOrder: -1, updatedAt: '2026-12-10T00:00:00.000Z', state: { name: 'To Do', type: 'unstarted' }, parent: null,
  project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: [] }, children: { nodes: [] }, attachments: { nodes: attachments } });

test('a ticket filed by hand on Linear gets the role when it is first read, and from the live role read; a plain one does not', async () => {
  const db = open(':memory:');
  const nodes = [issue('T-1', design), issue('T-2', plain), issue('T-3', about)];
  const fetchImpl = async (_u, init) => {
    const b = JSON.parse(init.body);
    if (/issues\(/.test(b.query)) return new Response(JSON.stringify({ data: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }), { status: 200 });
    const i = nodes.find(n => n.identifier === b.variables.id);
    return new Response(JSON.stringify({ data: { issue: { title: i.title, description: i.description, attachments: i.attachments } } }), { status: 200 });
  };
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, states: { in: { 'To Do': 'ready' } } });
  for (const e of await t.pull(db)) { const { stage, ...x } = e.payload; db.upsertTicket({ ...x, source: 'linear' }); }
  assert.deepEqual(['T-1', 'T-2', 'T-3'].map(id => db.ticket(id).roles), [['owner-review'], [], []]);
  assert.deepEqual(await t.roles('T-1'), ['owner-review']);
  assert.deepEqual(await t.roles('T-2'), []);
});
