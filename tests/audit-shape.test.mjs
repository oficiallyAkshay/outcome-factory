import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AUDIT_SHAPE, shapeFaults, reshape, scheduledAudits, shapeReport, fixShape } from '../src/audit-shape.mjs';
import { rulesNoPick } from '../src/roles.mjs';
import { open } from '../src/db.mjs';

const OLD = 'Run the audit.\n\nThe owner picks which findings to fix. Rank them first.\n- [ ] The owner picks one pick each.';

test('the templates carry the one shape word for word', () => {
  for (const f of ['template/index/audit.md', 'template/index/review.md', 'docs/reference/ticket-engine.md']) assert.ok(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').includes(AUDIT_SHAPE), f);
  assert.deepEqual(shapeFaults(AUDIT_SHAPE), []);
  assert.equal(rulesNoPick({ title: 'Sample Audit', body: AUDIT_SHAPE }), true);
});

test('old words and missing proof words are flagged, and the same text gives the same faults', () => {
  assert.deepEqual(shapeFaults(OLD), ['owner-picks', 'picks-which', 'one-pick-each', 'no-root-cause', 'no-typed-proof']);
  assert.deepEqual(shapeFaults(OLD), shapeFaults(OLD));
  assert.deepEqual(shapeFaults('The owner gets no pick. Group by root cause, typed proof.'), []);
  assert.deepEqual(shapeFaults('Audit. Root cause. Typed proof.'), []);
});

test('reshape drops the old sentences, adds the shape once, and is idempotent', () => {
  const once = reshape(OLD);
  assert.deepEqual(shapeFaults(once), []);
  assert.match(once, /Rank them first\./);
  assert.equal(reshape(once), once);
});

const board = [
  { id: 'P', title: 'Parent: Sample is audited on a schedule', intent: 'open' },
  { id: 'R', parent: 'P', title: 'Sample Audit (Dec 12)', body: OLD, intent: 'open' },
  { id: 'A', parent: 'R', title: 'Audit the sample repository', body: 'Fix every finding.', intent: 'open' },
  { id: 'F', parent: 'R', title: 'Sample Fixes (Dec 12)', body: OLD, intent: 'open' },
  { id: 'D', parent: 'P', title: 'Sample Audit (Dec 5)', body: OLD, intent: 'closed' },
  { id: 'X', title: 'Other Audit', body: OLD, intent: 'open' },
];

test('only open rounds and audits under a scheduled parent are read', () => {
  assert.deepEqual(scheduledAudits(board).map(t => t.id), ['R', 'A']);
  const r = shapeReport(board);
  assert.deepEqual(r.lines.at(-1), '2');
  assert.deepEqual(r.lines, shapeReport(board).lines);
});

test('a schedule set to Owner review: yes keeps the owner\'s pick, and proof shape leaves its tickets alone', () => {
  const set = (id, line) => board.map(t => (t.id === id ? { ...t, body: `${t.body ?? ''}\n\nOwner review: ${line}` } : t));
  assert.deepEqual(scheduledAudits(set('P', 'yes')), []);
  assert.deepEqual(scheduledAudits(set('R', 'yes')), []);
  assert.deepEqual(scheduledAudits(set('A', 'yes')).map(t => t.id), ['R']);
  assert.deepEqual(scheduledAudits(set('P', 'no')).map(t => t.id), ['R', 'A']);
  assert.equal(rulesNoPick({ title: 'Sample Audit', body: `${AUDIT_SHAPE}\n\nOwner review: yes` }), false);
  assert.equal(rulesNoPick({ title: 'Sample Audit', body: `${AUDIT_SHAPE}\n\nThe text says \`Owner review: yes\` elsewhere.` }), true);
});

test('proof shape --fix rewrites the flagged tickets and the count is then 0', () => {
  const db = open(':memory:');
  for (const t of board) db.upsertTicket({ source: 's', job: 'build', ...t });
  const r = fixShape(db);
  assert.deepEqual(r.fixed.sort(), ['A', 'R']);
  assert.equal(shapeReport(db.tickets()).lines.join('|'), '0');
  assert.equal(db.ticket('F').body, OLD);
  db.close();
});

test('the audit template says an audit that could not see the main view is not a pass', () => {
  const t = readFileSync(new URL('../template/index/audit.md', import.meta.url), 'utf8');
  assert.match(t, /Look at the loaded product before you pass it/);
  assert.match(t, /cannot draw the main view[\s\S]*is never a pass/);
});

test('the audit template fails a part not run and reads the skill from GitHub when the machine lacks it', () => {
  const t = readFileSync(new URL('../template/index/audit.md', import.meta.url), 'utf8');
  assert.match(t, /A part that was not run[\s\S]*"gate":"fail"[\s\S]*never a pass/);
  assert.match(t, /no audit skill or no `outcome-factory` command[\s\S]*read the skill from GitHub[\s\S]*"filing"/);
});

test('the audit template fixes the rule behind a class of cases, never the list of cases seen', () => {
  const t = readFileSync(new URL('../template/index/audit.md', import.meta.url), 'utf8');
  assert.match(t, /A finding about a class of inputs[\s\S]*names the rule that decides the class[\s\S]*changes that rule[\s\S]*never the list of cases seen/);
});

test('the audit template proves a behaviour fix by running it, and allows a word count only for a removal or a structure line', () => {
  const t = readFileSync(new URL('../template/index/audit.md', import.meta.url), 'utf8');
  assert.match(t, /fixes behaviour[\s\S]*runs the behaviour on main[\s\S]*how many cases still fail, target 0/);
  assert.match(t, /word count in source is allowed only for a removal or a structure line/);
});

test('the shape says a line has a typed proof or a short reason, and a plan whose line gives a reason and no proof is accepted', async () => {
  assert.match(AUDIT_SHAPE, /typed proof on every Done-when line, or a short reason when merged code alone settles it/);
  for (const f of ['template/index/audit.md', 'template/index/review.md']) assert.match(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /or a short reason when merged code alone settles it/, f);
  assert.match(readFileSync(new URL('../template/index/audit.md', import.meta.url), 'utf8'), /a typed proof on every Done-when line, or a short reason in `reasons`/);
  const { coverFaults } = await import('../src/proof-write.mjs');
  const rows = [{ line: 1, text: 'One' }];
  assert.deepEqual(coverFaults([], [{ line: 1, reason: 'Merged code alone settles it.' }], rows), []);
  assert.ok(coverFaults([], [], rows).length > 0);
});

test('a rerun fix names its line by key: the shape, the audit template, the filing guide and the door say so', () => {
  assert.match(AUDIT_SHAPE, /A rerun names the line each fix serves by its key, and a fix on another line is refused\./);
  const audit = readFileSync(new URL('../template/index/audit.md', import.meta.url), 'utf8');
  assert.match(audit, /Name each ticket's line by its key \(`lineKey`, or the key at the end of its title\) and by its number; the engine refuses a ticket on a line it does not serve and names the line its title fits\. A line you add to a reused outcome needs a ticket that names it\./);
  const guide = readFileSync(new URL('../docs/filing.md', import.meta.url), 'utf8');
  assert.match(guide, /A rerun fix names its line by key \(`lineKey`/);
  assert.match(guide, /A line a reused outcome gains needs a ticket that names it/);
});
