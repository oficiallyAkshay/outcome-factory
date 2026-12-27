// A picked audit finding is filed once, with its repository and its full text, whichever path files it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { reviewApply } from './fixtures/conductor-review.mjs';

const RB = { id: 'audit', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const HEAD = 'Outcome head.\n\n## Done when\n- Every finding is fixed\n';
const FIND = (key, repo) => ({ key, title: `Title of ${key}`, problem: `Impact: ${key} hurts.`, evidence: `Evidence of ${key} in src/x.mjs:3`, ...(repo ? { repo } : {}) });

async function picked(findings, rules = { repos: ['widgets', 'gadgets'], filing: { compound: 'OF-9' } }) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OF-1', source: 'test', title: 'Outcome head', body: HEAD, job: 'review', intent: 'open' });
  // One compound fix outcome takes the picks beside the audit's conductor (filing.compound), the path the plan and the fallback share.
  db.upsertTicket({ id: 'OF-9', source: 'test', title: 'Compound fixes', body: HEAD, job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'OF-2', source: 'test', title: 'Full audit', labels: ['role:audit-pick'], parent: 'OF-1', job: 'build', intent: 'open', line: 1 });
  db.startRun({ id: 'OF-2#1', ticket: 'OF-2', job: 'build' });
  const adapters = { agent: { run: async () => ({ status: 'done', skill: 'skills/audit@pinned', parts: [{ part: 'all', ran: 'ran' }], result: 'x', findings }) }, tracker: local({ db }) };
  const code = { report: () => 'ok' };
  const go = () => runJob(db, { run: 'OF-2#1', runbook: RB, ticket: db.ticket('OF-2'), adapters, code, rules });
  await go();
  answer(db, 'OF-2', { round: db.openQuestion('OF-2').round, text: findings.map(f => f.key).join('; ') });
  await go();
  return { db, adapters, rules, made: () => db.tickets().filter(t => db.entries(t.id, 'covers').length) };
}

test('a pick of a named repository files its outcome and ticket with that repo label, and asks nothing, when the plan names none', async () => {
  const { db, adapters, rules } = await picked([FIND('slow-start', 'widgets')]);
  await reviewApply(db, adapters, rules, 'OF-1', { verdict: 'files', files: [{ title: 'Fix the slow start', goal: 'g', covers: ['slow-start'], children: [{ title: 'Speed up the start', body: 'Make it fast.', covers: ['slow-start'] }] }] });
  const leaf = db.tickets().find(t => /Speed up the start/.test(t.title));
  assert.equal(leaf.repo, 'widgets');
  assert.ok(db.tickets().filter(t => /Fix the slow start/.test(t.title)).every(t => t.repo === 'widgets'), 'the new outcome has the label too');
  assert.equal(db.tickets().filter(t => db.openQuestion(t.id) && /repository/i.test(db.openQuestion(t.id).body.text)).length, 0);
  assert.match(leaf.body, /Impact: slow-start hurts\./);
  assert.match(leaf.body, /Evidence of slow-start in src\/x\.mjs:3/);
});

const later = (db, f, round) => db.addEntry({ ticket: 'OF-2', kind: 'pick', key: `picked:OF-2:${round}`, body: { ticket: 'OF-2', round, title: 'Full audit', answer: f.key, findings: [{ key: f.key, title: f.title, body: `${f.problem} Evidence: ${f.evidence}`, repo: 'widgets' }] } });

test('three picks that one plan groups in one ticket make one ticket: the fallback files none of them again', async () => {
  const f = [FIND('one-a', 'widgets'), FIND('two-b', 'widgets'), FIND('three-c', 'widgets')];
  const { db, adapters, rules, made } = await picked([f[0]]);
  const keys = f.map(x => x.key);
  await reviewApply(db, adapters, rules, 'OF-1', { verdict: 'files', files: [{ title: 'Fix the three', goal: 'g', covers: keys, children: [{ title: 'Fix all three together', body: 'All.', covers: keys }] }] });
  later(db, f[1], 2); later(db, f[2], 3);
  await reviewApply(db, adapters, rules, 'OF-1', { verdict: 'more', tickets: [] });
  assert.equal(made().length, 1, 'one ticket, not one for each pick and one for all');
});

test('a pick the fallback filed is not filed again by a later plan that covers it', async () => {
  const f = [FIND('one-a', 'widgets'), FIND('two-b', 'widgets')];
  const { db, adapters, rules, made } = await picked(f);
  await reviewApply(db, adapters, rules, 'OF-1', { verdict: 'more', tickets: [] });
  const before = made().length;
  assert.ok(before >= 1);
  later(db, f[0], 4);
  await reviewApply(db, adapters, rules, 'OF-1', { verdict: 'files', files: [{ title: 'Fix a', goal: 'g', covers: ['one-a'], children: [{ title: 'Fix a again', body: 'A.', covers: ['one-a'] }] }] });
  assert.equal(made().length, before);
});
