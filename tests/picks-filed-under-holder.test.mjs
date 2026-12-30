// The owner's picks are filed under the outcome that asked for them, on the Done-when line they serve, in blocking order, never as a
// new root outcome beside it (owner, 2026-12-12: "should have been filed not at the root, should have been filed intelligently by the
// filer in the correct blocking order"). One pick is filed once, whichever path reaches it first. A done outcome is reopened and
// takes them too; one with no line the pick names gains a fix line. Only an audit round holds a fix outcome of its own inside it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { pickNeedKey } from '../src/filing.mjs';
import { withKey } from '../src/stage.mjs';

// The model read of the copy check (src/audit-copy.mjs): every pair of tickets of these tests is two faults.
const TWO_FAULTS = { complete: async () => JSON.stringify({ same: false, why: 'A test read.' }) };

const finding = (key, file) => ({ key, title: `Fix ${key}`, body: `Problem ${key}. Evidence: src/${file}`, repo: 'engine' });

function world({ holderLines = true } = {}) {
  const db = open(':memory:');
  const adapters = { tracker: local({ db }), agent: TWO_FAULTS };
  const { code } = builtins(adapters, { repos: ['engine'] });
  db.upsertTicket({ id: 'OUT', source: 's', title: 'Audit the ticket sync', repo: 'engine', job: 'review', intent: 'open',
    body: holderLines ? 'Goal.\n\n## Done when\n- The audit is written\n- You pick which findings to fix, and those are fixed' : 'Goal.' });
  db.upsertTicket({ id: 'AUD', source: 's', title: 'Audit of the ticket sync', parent: 'OUT', job: 'build', intent: 'open', line: 2, repo: 'engine', labels: ['role:audit-pick'] });
  db.upsertTicket({ id: 'OLD', source: 's', title: 'An earlier report', parent: 'OUT', job: 'build', intent: 'closed', line: 1, repo: 'engine' });
  const pick = (round, findings) => {
    const body = { ticket: 'AUD', round, title: 'Audit of the ticket sync', answer: findings.map(f => f.key).join('; '), repo: 'engine', ...(holderLines ? { line: 2 } : {}), findings };
    db.addEntry({ ticket: 'AUD', kind: 'pick', key: `picked:AUD:${round}`, body });
    return body;
  };
  const apply = (run, review, picks) => code['outcome.apply']({ db, run, ticket: db.ticket('OUT'), step: {}, outputs: { filing: { only: true, picks }, review: { status: 'done', result: 'x', ...review } } });
  return { db, pick, apply };
}
const fixes = db => db.tickets().filter(t => db.entries(t.id, 'covers').length);

test('a pick from an audit whose outcome has a pick line files tickets under that outcome, on that line, with blockers in picked order', async () => {
  const { db, pick, apply } = world();
  const p1 = pick(1, [finding('drop-it', 'failure.mjs'), finding('labels', 'linear.mjs')]);
  await apply('OUT#filing-1', { verdict: 'files', files: [] }, [p1]);
  assert.equal(db.tickets().filter(t => /^Fix the findings of /.test(withKey(t.title) ?? '')).length, 0, 'no root outcome');
  const first = fixes(db);
  assert.equal(first.length, 2, 'two tickets, one per finding');
  for (const t of first) {
    assert.equal(t.parent, 'OUT', 'under the outcome that asked');
    assert.equal(t.line, 2, 'on its pick line');
    assert.deepEqual(t.blockers, ['AUD'], 'waits on the open audit it came from, never on the done report');
  }
  assert.ok(db.entries('AUD', 'need').some(e => e.key === pickNeedKey('AUD', 1)), 'the pick is marked filed');
  // A later pick that changes the same file waits on the earlier fix; the audit is done now, so it blocks nothing.
  db.upsertTicket({ id: 'AUD', source: 's', intent: 'closed' });
  const p2 = pick(2, [finding('drop-it-again', 'failure.mjs')]);
  await apply('OUT#filing-2', { verdict: 'files', files: [] }, [p2]);
  const later = fixes(db).find(t => !first.some(f => f.id === t.id));
  const same = first.find(t => /drop-it/i.test(t.title));
  assert.deepEqual(later.blockers, [same.id], 'waits only on the open fix to the same file');
});

test('the same pick reaching both paths files one ticket', async () => {
  const { db, pick, apply } = world();
  const p1 = pick(1, [finding('drop-it', 'failure.mjs')]);
  // The review's plan covers the pick.
  await apply('OUT#1', { verdict: 'files', files: [{ title: 'Fix the drop answer', goal: 'g', lines: ['x'], children: [{ title: 'Read Drop it only as the whole answer', body: 'b', covers: ['drop-it'], repo: 'engine' }] }] }, [p1]);
  assert.equal(fixes(db).length, 1);
  // A later review names the same pick as more work: it is not filed again.
  const lines = [{ line: 1, result: 'met', value: 'v', method: 'm', evidence: 'e' }, { line: 2, result: 'not met', value: 'v', method: 'm', evidence: 'e' }];
  await code2(db)('OUT#2', { verdict: 'more', lines, tickets: [{ title: 'Treat an answer as Drop it only when it is the whole answer', body: 'b', line: 2, covers: ['drop-it'], repo: 'engine' }] });
  assert.equal(db.children('OUT').filter(t => /drop/i.test(t.title)).length, 1, 'one ticket for the pick');
  // And the pick path, reaching the same pick again, files nothing more.
  const again = { ...p1, round: 3 };
  db.addEntry({ ticket: 'AUD', kind: 'pick', key: 'picked:AUD:3', body: again });
  await apply('OUT#filing-3', { verdict: 'files', files: [] }, [again]);
  assert.equal(fixes(db).length, 1, 'still one ticket');
  assert.ok(db.entries('AUD', 'need').some(e => e.key === pickNeedKey('AUD', 3)), 'the second reach is marked filed by the first ticket');
});

function code2(db) {
  const { code } = builtins({ tracker: local({ db }), agent: TWO_FAULTS }, { repos: ['engine'] });
  return (run, review) => code['outcome.apply']({ db, run, ticket: db.ticket('OUT'), step: {}, outputs: { children: db.children('OUT').map(c => ({ id: c.id })), review: { status: 'done', result: 'x', ...review } } });
}

// A review with findings on a done outcome adds to that outcome (OSS fault: two review-made "Fix the findings of ..." outcomes were
// folded back by hand, 2026-12-12): the same outcome reopens, the tickets sit under it, and no outcome is made.
const outcomes = db => db.tickets().filter(t => t.job === 'review').length;
test('a review with findings on a done outcome reopens that outcome and files the tickets under it, with no new outcome', async () => {
  const { db, pick, apply } = world();
  db.upsertTicket({ id: 'OUT', source: 's', intent: 'closed' });
  assert.equal(db.ticket('OUT').stage, 'done');
  const before = outcomes(db);
  const p1 = pick(1, [finding('drop-it', 'failure.mjs'), finding('labels', 'linear.mjs')]);
  await apply('OUT#filing-1', { verdict: 'files', files: [] }, [p1]);
  assert.equal(db.tickets().filter(t => /^Fix the findings of /.test(withKey(t.title) ?? '')).length, 0, 'no fix outcome');
  assert.equal(outcomes(db), before, 'the count of outcomes is unchanged');
  assert.notEqual(db.ticket('OUT').stage, 'done', 'the outcome is open again');
  assert.equal(db.ticket('OUT').intent, 'open');
  const filed = fixes(db);
  assert.equal(filed.length, 2);
  for (const t of filed) { assert.equal(t.parent, 'OUT'); assert.equal(t.line, 2, 'on the line the pick names'); }
});

test('a review with findings on an outcome that has no line for them adds a fix line and files the tickets on it', async () => {
  const { db, pick, apply } = world({ holderLines: false });
  db.upsertTicket({ id: 'OUT', source: 's', intent: 'closed' });
  const before = outcomes(db);
  await apply('OUT#filing-1', { verdict: 'files', files: [] }, [pick(1, [finding('drop-it', 'failure.mjs')])]);
  assert.equal(outcomes(db), before, 'no outcome is made, open or done');
  assert.match(db.ticket('OUT').body, /Picked fixes landed/, 'the outcome gains a Done-when line for the findings');
  const [t] = fixes(db);
  assert.equal(t.parent, 'OUT');
  assert.equal(t.line, 1, 'on the new line');
  assert.notEqual(db.ticket('OUT').stage, 'done');
});

test('an audit round still keeps its picks in its own fix outcome inside the round', async () => {
  const { db, pick, apply } = world({ holderLines: false });
  db.upsertTicket({ id: 'OUT', source: 's', title: 'Widgetry Audit (Dec 12)' });
  await apply('OUT#filing-1', { verdict: 'files', files: [] }, [pick(1, [finding('drop-it', 'failure.mjs')])]);
  const round = db.tickets().find(t => /^Widgetry Fixes \(Dec 12\)/.test(withKey(t.title) ?? ''));
  assert.ok(round, 'the round fix outcome is made');
  assert.equal(round.parent, 'OUT', 'inside the round');
  assert.equal(fixes(db)[0]?.parent ?? db.children(round.id)[0]?.parent, round.id, 'the fix sits in the round fix outcome');
});

// A pick whose audit sits under a closed work ticket that is no outcome (live fault: the fix was filed under that closed ticket, sat
// in a group with no head and held back every new filing of its work stream): it goes to the nearest open outcome above, or is
// refused with the reason written on the ticket, and nothing is filed under the closed ticket.
function heldByWork({ top = true } = {}) {
  const db = open(':memory:');
  const adapters = { tracker: local({ db }), agent: TWO_FAULTS };
  const { code } = builtins(adapters, { repos: ['engine'] });
  if (top) db.upsertTicket({ id: 'TOP', source: 's', title: 'Make filing safe', repo: 'engine', job: 'review', intent: 'open', body: 'Goal.\n\n## Done when\n- Filing is safe' });
  db.upsertTicket({ id: 'WORK', source: 's', title: 'Review the sync', ...(top ? { parent: 'TOP' } : {}), job: 'build', intent: 'closed', repo: 'engine', line: 1, body: 'Do it.\n\n## Done when\n- It is reviewed\n- Its picks are fixed' });
  db.upsertTicket({ id: 'AUD', source: 's', title: 'Audit of the sync', parent: 'WORK', job: 'build', intent: 'closed', repo: 'engine', labels: ['role:audit-pick'] });
  const body = { ticket: 'AUD', round: 1, title: 'Audit of the sync', answer: 'drop-it', repo: 'engine', line: 2, findings: [{ ...finding('drop-it', 'failure.mjs'), line: 2 }] };
  db.addEntry({ ticket: 'AUD', kind: 'pick', key: 'picked:AUD:1', body });
  const apply = () => code['outcome.apply']({ db, run: 'WORK#filing-1', ticket: db.ticket('WORK'), step: {}, outputs: { filing: { only: true, picks: [body] }, review: { status: 'done', result: 'x', verdict: 'files', files: [] } } });
  return { db, apply };
}

test('a pick under a closed holder that is no outcome files under the nearest open outcome above it, on its fix line', async () => {
  const { db, apply } = heldByWork();
  await apply();
  const [t, ...more] = fixes(db);
  assert.equal(more.length, 0);
  assert.equal(t.parent, 'TOP', 'under the open outcome above, never under the closed work ticket');
  assert.equal(db.children('WORK').filter(k => k.id !== 'AUD').length, 0, 'nothing under the closed work ticket');
  assert.equal(db.ticket('WORK').intent, 'closed', 'the work ticket stays closed');
  assert.match(db.ticket('TOP').body, /Picked fixes landed/, 'the outcome above gains its fix line');
  assert.equal(t.line, 2, 'on that fix line, not on the line the pick named on the work ticket');
  assert.ok(db.entries('AUD', 'need').some(e => e.key === pickNeedKey('AUD', 1)), 'the pick is marked filed');
});

test('a pick under a closed holder with no open outcome above is refused, with the reason on the holder and the audit', async () => {
  const { db, apply } = heldByWork({ top: false });
  const out = await apply();
  assert.equal(fixes(db).length, 0, 'nothing is filed');
  assert.equal(db.children('WORK').filter(k => k.id !== 'AUD').length, 0);
  assert.match(out.refused?.[0]?.why ?? '', /WORK, which holds the audit, is no outcome and is closed, and no open outcome is above it/);
  assert.ok(db.entries('WORK', 'note').some(e => /no open outcome is above it/.test(e.body.text)), 'the reason is on the holder');
  assert.ok(db.entries('AUD', 'note').some(e => /no open outcome is above it/.test(e.body.text)), 'the reason is on the audit');
  assert.ok(db.entries('AUD', 'need').some(e => e.key === pickNeedKey('AUD', 1) && e.body.plan?.refused), 'marked, so no filing run starts again');
});

test('the ticket door refuses a child under a closed ticket that is no outcome; a revert and a gate may go there', async () => {
  const { fileChild } = await import('../src/child.mjs');
  const db = open(':memory:');
  const adapters = { tracker: local({ db }), agent: TWO_FAULTS };
  db.upsertTicket({ id: 'WORK', source: 's', title: 'Done work', job: 'build', intent: 'closed', repo: 'engine' });
  db.upsertTicket({ id: 'DONE', source: 's', title: 'Done outcome', job: 'review', intent: 'closed', repo: 'engine', body: 'G.\n\n## Done when\n- x' });
  await assert.rejects(fileChild(db, adapters, 'WORK', { title: 'Fix it', body: 'b', repo: 'engine', job: 'build', key: 'k1' }), /WORK is closed and is no outcome/);
  assert.equal(db.children('WORK').length, 0, 'nothing written');
  assert.ok(await fileChild(db, adapters, 'WORK', { title: 'Revert: x', body: 'b', repo: 'engine', job: 'build', key: 'k2', closed: 'a revert' }));
  assert.ok(await fileChild(db, adapters, 'WORK', { title: 'Fix or skip: x', body: 'b', kind: 'gate', key: 'k3' }));
  assert.ok(await fileChild(db, adapters, 'DONE', { title: 'Fix it', body: 'b', repo: 'engine', job: 'build', key: 'k4', line: 1 }), 'a done outcome still takes a child');
});
