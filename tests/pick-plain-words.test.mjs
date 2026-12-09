// An audit pick reads in plain words (owner, 2026-12-09: "human unreadable"): a short label, a short description with no path, the
// technical detail kept as evidence, and an open question can be written again in place without breaking its answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, rewriteQuestion } from '../src/questions.mjs';
import { findingsOf, pickQuestion, picksOf, NONE } from '../src/picks.mjs';
import { createApi } from '../src/api.mjs';

const LIVE = { key: 'stop-testing-on-node-20', title: 'Stop testing on Node 20 (ci-cost, small)',
  problem: 'Stop testing on Node 20 (ci-cost, small). Current: CI runs the suite on Node 20 and Node 22. Result: every run takes twice as long. Expected: one Node line. Where: .github/workflows/ci.yml:31, package.json:12.',
  evidence: '.github/workflows/ci.yml:31, package.json:12' };

test('a label drops its "(kind, size)" tail and any "(file:line)" tag', () => {
  const q = pickQuestion([{ key: 'a', title: 'Stop testing on Node 20 (ci-cost, small)', text: 'x' }, { key: 'b', title: 'Check the owner first (src/rebuildables.mjs:98-137)', text: 'y' }]);
  assert.deepEqual(q.choices.slice(0, 2).map(c => c.label), ['Stop testing on Node 20', 'Check the owner first']);
});

test('the description never repeats the label and holds no path or line number', () => {
  const q = pickQuestion(findingsOf({ findings: [LIVE] }));
  const d = q.choices[0].description;
  assert.ok(!/Stop testing on Node 20/.test(d), d);
  assert.ok(!/ci\.yml|package\.json|:\d+|\//.test(d), d);
  assert.match(d, /CI runs the suite on Node 20 and Node 22/);
});

test('a description is at most three sentences, and a finding with only technical text has none', () => {
  const four = { key: 'k', title: 'Short title', text: 'One is here. Two is here. Three is here. Four is here.' };
  assert.equal(pickQuestion([four]).choices[0].description, 'One is here. Two is here. Three is here.');
  const tech = pickQuestion([{ key: 'k2', title: 'Short title', text: 'See src/a/b.mjs:10.' }]);
  assert.equal(tech.choices[0].description, undefined);
});

test('the technical detail stays whole in the evidence and in the pick text that files the ticket', () => {
  const q = pickQuestion(findingsOf({ findings: [LIVE] }));
  assert.match(q.evidence[0], /ci\.yml:31/);
  assert.match(q.picks[0].text, /ci\.yml:31/);
});

test('a finding with a detail field keeps it as evidence only', () => {
  const f = findingsOf({ findings: [{ key: 'tok', title: 'Releases fail when the token expires', problem: 'The release step stops. The fix renews the token. Releases then finish.', detail: 'scripts/release.mjs:44 reads the old token' }] });
  const q = pickQuestion(f);
  assert.equal(q.choices[0].description, 'The release step stops. The fix renews the token. Releases then finish.');
  assert.match(q.evidence[0], /scripts\/release\.mjs:44/);
});

test('the question is one short plain sentence that names the repository', () => {
  assert.equal(pickQuestion(findingsOf({ findings: [LIVE, { ...LIVE, key: 'b', title: 'Other' }] }), { repo: 'acme/Pierless' }).text, 'The audit of Pierless found 2 things to fix. Pick the ones to fix, or pick none.');
  assert.equal(pickQuestion(findingsOf({ findings: [LIVE] })).text, 'The audit found 1 thing to fix. Pick the ones to fix, or pick none.');
});

const asked = () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A-1', source: 't', job: 'build', intent: 'open' });
  const q = pickQuestion(findingsOf({ findings: [LIVE, { key: 'second-one', title: 'Second one (bug, small)', problem: 'It breaks.' }] }));
  ask(db, 'A-1', q);
  return { db, q };
};
const PLAIN = { round: 1, text: 'The audit of Pierless found 2 things to fix. Pick the ones to fix, or pick none.',
  choices: [{ label: 'Test on one Node line', description: 'CI runs two Node lines. Runs take twice as long.' }, { label: 'Fix the break' , description: 'It breaks.' }, { label: NONE }, { label: 'Something else', description: 'Type what to file instead' }] };

test('an open question is written again in place; the page routes show it; an answer by the new label or the old slug resolves', () => {
  const { db } = asked();
  rewriteQuestion(db, 'A-1', PLAIN);
  const q = db.openQuestion('A-1');
  assert.equal(q.body.text, PLAIN.text);
  assert.deepEqual(q.body.choices.map(c => c.label), PLAIN.choices.map(c => c.label));
  assert.equal(q.body.suggestion, 'Test on one Node line');
  assert.deepEqual(picksOf(q.body, { choice: 'Fix the break; Test on one Node line' }).keys.sort(), ['second-one', 'stop-testing-on-node-20']);
  assert.deepEqual(picksOf(q.body, { choice: 'second-one' }).keys, ['second-one']);
  assert.equal(db.entries('A-1', 'question')[0].body.picks[0].label, 'Test on one Node line');
});

test('a rewrite is refused for an answered question, a wrong round or another choice count; it leaves a note entry otherwise', () => {
  const { db } = asked();
  assert.throws(() => rewriteQuestion(db, 'A-1', { ...PLAIN, round: 2 }), { status: 409 });
  assert.throws(() => rewriteQuestion(db, 'A-1', { ...PLAIN, choices: PLAIN.choices.slice(1) }), { status: 400 });
  assert.equal(db.entries('A-1', 'note').length, 0);
  rewriteQuestion(db, 'A-1', PLAIN);
  assert.equal(db.entries('A-1', 'note').filter(n => /^The question of round 1 was written again/.test(n.body.text)).length, 1);
  db.addEntry({ ticket: 'A-1', kind: 'answer', round: 1, body: { choice: NONE }, key: 'a:A-1:1' });
  assert.throws(() => rewriteQuestion(db, 'A-1', PLAIN), { status: 409 });
});

test('PUT /api/questions/:ticket rewrites an open question; GET /api/questions?state=open and the ticket entries show it; a wrong round is 409, a wrong count 400', async () => {
  const { db } = asked();
  const srv = createApi(db, {}).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const put = (b) => fetch(`${base}/api/questions/A-1`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  assert.equal((await put({ ...PLAIN, round: 3 })).status, 409);
  assert.equal((await put({ ...PLAIN, choices: PLAIN.choices.slice(2) })).status, 400);
  assert.equal((await put(PLAIN)).status, 200);
  const open = await (await fetch(`${base}/api/questions?state=open`)).json();
  assert.equal(open[0].text, PLAIN.text);
  assert.equal(open[0].choices[0].label, 'Test on one Node line');
  assert.equal(open[0].picks[0].label, 'Test on one Node line');
  assert.equal(db.entries('A-1', 'question')[0].body.choices[0].label, 'Test on one Node line');
  srv.close();
});
