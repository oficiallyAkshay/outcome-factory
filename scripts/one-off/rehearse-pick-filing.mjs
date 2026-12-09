// Rehearsal on the local board, in memory (no live engine, no work.db, no Linear): an audit ticket under an outcome head returns
// findings, the owner picks, one pick names an unknown repository (so a question asks where to file it), and each filed ticket prints.
import { open } from '../../src/db.mjs';
import { runJob } from '../../src/runner.mjs';
import { answer } from '../../src/questions.mjs';
import { local } from '../../adapters/tracker/local.mjs';
import { doneWhenDetail } from '../../src/stage.mjs';

const db = open(':memory:');
db.upsertTicket({ id: 'OF-1', source: 'test', title: 'Ensemble stays safe', body: 'Keep it safe.\n\n## Done when\n- Every secret is rotated\n- The audit finds no open hole\n', job: 'review', intent: 'open', repo: 'ensemble' });
db.upsertTicket({ id: 'OF-2', source: 'test', title: 'Full audit', parent: 'OF-1', job: 'build', intent: 'open', repo: 'ensemble', line: 2 });
db.startRun({ id: 'OF-2#1', ticket: 'OF-2', job: 'build' });
const findings = [
  { key: 'leakgate-ci-x', title: 'The leak check does not run in CI', problem: 'CI never starts the leak scan.', evidence: '.github/workflows', done: ['CI runs the leak scan on every pull request', 'A seeded leak fails the check'], line: 1 },
  { key: 'no-security-policy', title: 'The repository has no SECURITY.md', problem: 'No SECURITY.md exists.', evidence: 'repo root', repo: 'mystery' },
  { key: 'stale-pull-request', title: 'A pull request is three weeks old', problem: 'Pull request 105 is stale.', evidence: 'pr 105' },
];
const adapters = { agent: { run: async () => ({ status: 'done', result: 'Three findings.', findings }) }, tracker: local({ db }) };
const rules = { repos: ['ensemble', 'astra'] };
const go = () => runJob(db, { run: 'OF-2#1', runbook: { id: 'audit', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] }, ticket: db.ticket('OF-2'), adapters, code: { report: () => 'ok' }, rules });
const say = (t, a) => console.log(`${t} -> ${a}`);

say('run', (await go()).state);
let q = db.openQuestion('OF-2');
say('question', q.body.text);
answer(db, 'OF-2', { round: q.round, text: 'leakgate-ci-x; no-security-policy; stale-pull-request' });
say('run after the pick', (await go()).state);
q = db.openQuestion('OF-2');
say('question', q.body.text);
say('choices', q.body.choices.map(c => c.label).join(', '));
answer(db, 'OF-2', { round: q.round, choice: 'astra', text: '' });
say('run after the repository answer', (await go()).state);
await go(); // a repeat files nothing more

const row = t => `\n${t.id}\n  title:  ${t.title}\n  parent: ${t.parent}\n  state:  ${t.stage} (intent ${t.intent})\n  repo:   ${t.repo}\n  line:   ${t.line}\n  job:    ${t.job}   blockers: ${JSON.stringify(t.blockers)}\n  done when: ${JSON.stringify(doneWhenDetail(t.body).map(l => l.text))}`;
for (const h of db.children('OF-1').filter(t => t.id !== 'OF-2')) {
  console.log(row(h));
  for (const t of db.children(h.id)) console.log(row(t).replace(/\n/g, '\n    '));
}
console.log(`\nneed entry on OF-2: ${JSON.stringify(db.entries('OF-2', 'need').map(e => e.body))}`);
for (const t of []) {
  console.log(`\n${t.id}\n  title:  ${t.title}\n  parent: ${t.parent}\n  state:  ${t.stage} (intent ${t.intent})\n  repo:   ${t.repo}\n  line:   ${t.line}\n  job:    ${t.job}   blockers: ${JSON.stringify(t.blockers)}\n  done when: ${JSON.stringify(doneWhenDetail(t.body).map(l => l.text))}`);
}
console.log(`\nmade on OF-1 (the head): ${db.entries('OF-1', 'made').map(e => e.key).join(' | ')}; made on the head: ${db.entries(db.children('OF-1').find(t => t.id !== 'OF-2').id, 'made').map(e => e.key).join(' | ')}`);
