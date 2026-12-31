// The one pass over the old proofs (src/proof-convert.mjs): code reads each counted typed proof once, rewrites a selector that differs
// from the last agent reading, records a reason where code cannot read, and writes the measure of a judged proof that stays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ENGINE_MACHINE } from '../src/proof-typed.mjs';
import { judgedNumbers } from '../src/proof-check.mjs';
import { convertOldProofs, chooseSelector, candidates, judgedMeasure } from '../src/proof-convert.mjs';

const trig = { type: 'clock', every: 5, unit: 'minutes' };
const num = { comparison: '>=', number: 0, unit: 'count' };
const gh = (select = 'count:') => ({ target: num, window: null, trigger: trig, source: { type: 'github-query', repo: 'acme/widgets', query: 'releases', select }, readOn: 'anywhere' });
const cmd = { target: num, window: null, trigger: trig, source: { type: 'command', command: 'echo 2', read: 'the number' }, readOn: ENGINE_MACHINE };
const judged = { target: 'yes', window: null, trigger: trig, source: { type: 'judged-text', text: 'the page', question: 'Is it fine?' }, readOn: 'anywhere' };

function board(proofs) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: `## Done when\n${proofs.map((_, i) => `- Line ${i + 1}`).join('\n')}` });
  proofs.forEach((p, i) => db.setTypedProof('G', i + 1, p));
  return db;
}
const ctx = body => ({ gh: async () => body, slug: r => r, machine: ENGINE_MACHINE });
const shell = out => async () => out;

test('a code reading that equals the agent reading is stored, and the line no longer counts', async () => {
  const db = board([gh()]);
  db.addCheckIns('G', 1, [{ value: 3, made: 1000, saw: 'three' }]);
  const r = await convertOldProofs(db, { apply: true, ctx: ctx('[1,2,3]') });
  assert.equal(r.stored, 1);
  assert.equal(judgedNumbers(db).total, 0);
});

test('a dry run writes nothing', async () => {
  const db = board([gh()]);
  db.addCheckIns('G', 1, [{ value: 3, made: 1000, saw: 'three' }]);
  const r = await convertOldProofs(db, { ctx: ctx('[1,2,3]') });
  assert.equal(r.stored, 1);
  assert.equal(judgedNumbers(db).total, 1);
});

test('a selector that differs from the agent reading is rewritten to the one that gives it', async () => {
  const db = board([gh('count:')]);
  db.addCheckIns('G', 1, [{ value: 2, made: 1000, saw: 'the open ones: 2' }]);
  const r = await convertOldProofs(db, { apply: true, ctx: ctx('{"total_count":2,"items":[1,2,3]}') });
  assert.equal(r.rewritten, 1);
  assert.match(db.lines('G')[0].proof.source.select, /^(field:total_count|count:items)$/);
  assert.equal(judgedNumbers(db).total, 0);
});

test('where code cannot read, or no selector gives the agent number, the line reason names the source type or the selector', async () => {
  const db = board([gh(), gh(), cmd]);
  for (const n of [1, 2, 3]) db.addCheckIns('G', n, [{ value: 7, made: 1000, saw: 'seven' }]);
  const bad = { ...ctx('[1]'), gh: async () => { throw new Error('gh exited 1'); } };
  let r = await convertOldProofs(db, { apply: true, ctx: bad, sync: async () => null, run: shell('1\n') });
  assert.equal(r.reasoned, 3);
  assert.equal(judgedNumbers(db).total, 0, 'each reason is an exception');
  const agreeing = board([gh()]);
  agreeing.addCheckIns('G', 1, [{ value: 1, made: 1000, saw: 'one' }]);
  const same = await convertOldProofs(agreeing, { ctx: ctx('[1]') });
  assert.equal(same.stored, 1);
  assert.match(r.lines[2].what, /command/);
});

test('a judged proof that stays gets a measure from its line', async () => {
  const db = board([judged]);
  const r = await convertOldProofs(db, { apply: true });
  assert.equal(r.measured, 1);
  assert.equal(db.lines('G')[0].proof.measure, 'line 1');
  assert.equal(judgedNumbers(db).total, 0);
});

test('selector candidates', () => {
  assert.equal(chooseSelector('{"a":{"b":4},"list":[1,2]}', 2), 'count:list');
  assert.equal(chooseSelector('{"runs":[{"conclusion":"success"}]}', 1, { was: 'field:runs.0.conclusion=success' }), 'field:runs.0.conclusion=success');
  assert.equal(chooseSelector('not json', 1), null);
  assert.ok(candidates('[1,2]').some(c => c.select === 'count:' && c.value === 2));
  assert.equal(judgedMeasure('The clock canary is read [x-y]'), 'the clock canary is read');
});

import { noEvidence } from '../src/proof-check.mjs';
import { reasonsOf } from '../src/proof-write.mjs';
import { evidenceNamed } from '../src/proof-convert.mjs';

const bare = (text, question = 'Is it fine?') => ({ ...judged, source: { type: 'judged-text', text, question } });

test('a judged yes proof that names a pull request gets it as evidence; one that names nothing gets a reason', async () => {
  const db = board([bare('acme/widgets#12 is merged'), bare('the page looks right')]);
  assert.equal(noEvidence(db).total, 2);
  const r = await convertOldProofs(db, { apply: true, ctx: { ...ctx('{"merged":true}') } });
  assert.equal(r.evidenced, 1);
  assert.equal(r.lacking, 1);
  assert.deepEqual(db.lines('G')[0].proof.source.evidence, [{ type: 'pull-request', repo: 'acme/widgets', number: 12, select: 'field:merged' }]);
  assert.equal(noEvidence(db).total, 0);
  assert.equal(r.noEvidenceAfter, 0);
});

test('a dry run leaves the judged proofs without evidence as they are; evidence code cannot read gets a reason', async () => {
  const db = board([bare('acme/widgets#12 is merged')]);
  const dry = await convertOldProofs(db, { ctx: ctx('{"merged":true}') });
  assert.equal(dry.evidenced, 1);
  assert.equal(noEvidence(db).total, 1);
  const bad = { ...ctx(''), gh: async () => { throw new Error('gh exited 1'); } };
  const r = await convertOldProofs(db, { apply: true, ctx: bad });
  assert.equal(r.evidenced, 0);
  assert.equal(r.lacking, 1);
  assert.equal(noEvidence(db).total, 0);
});

test('evidenceNamed reads pull requests and web addresses, and nothing else', () => {
  assert.deepEqual(evidenceNamed('see acme/widgets pull request 7 and https://example.com/a.'), [
    { type: 'pull-request', repo: 'acme/widgets', number: 7, select: 'field:merged' },
    { type: 'web-page', url: 'https://example.com/a', read: 'the page text', select: 'match:.' }]);
  assert.deepEqual(evidenceNamed('the page is fine'), []);
});

test('the lines that stay exceptions are named in one comment on the report ticket, also when an earlier pass reasoned them', async () => {
  const db = board([bare('the page looks right'), bare('acme/widgets#12 is merged')]);
  await convertOldProofs(db, { apply: true, ctx: ctx('{"merged":true}') });
  const posts = [];
  const r = await convertOldProofs(db, { apply: true, ctx: ctx('{"merged":true}'), comment: async (t, text, key) => posts.push({ t, text, key }) });
  assert.equal(r.lacking, 0);
  assert.equal(r.commented, 1);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].t, 'OSS-4660');
  assert.match(posts[0].text, /G line 1: Line 1\. Code lacks: a pull request/);
  assert.doesNotMatch(posts[0].text, /line 2/);
  const dry = [];
  await convertOldProofs(db, { ctx: ctx(''), comment: async (...a) => dry.push(a) });
  assert.equal(dry.length, 0);
});

test('the scheduled pass records a reason for an unreadable source and stores an equal reading', async () => {
  const { scheduledConvert, CONVERT_EVERY_HOURS } = await import('../src/proof-convert.mjs');
  assert.ok(CONVERT_EVERY_HOURS <= 24);
  const db = board([gh(), cmd]);
  db.addCheckIns('G', 1, [{ value: 3, made: 1000, saw: 'three' }]);
  db.addCheckIns('G', 2, [{ value: 2, made: 1000, saw: 'two' }]);
  const sent = [];
  const r = await scheduledConvert(db, { ctx: ctx('[1,2,3]'), run: async () => { throw Object.assign(new Error('exit 127'), { code: 127 }); }, tracker: { comment: async (...a) => { sent.push(a); } } });
  assert.equal(r.stored, 1);
  assert.equal(r.reasoned, 1);
  assert.equal(judgedNumbers(db).total, 0, 'both lines leave the count');
});

// A number target reworded as a judged yes (src/proof-check.mjs rewordedNumber): the pass restores a typed proof or records a reason.
function reworded(from) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- Line 1\n- Line 2' });
  db.setTypedProof('G', 1, from);
  db.setTypedProof('G', 2, { ...judged, target: { comparison: '>=', number: 1, unit: 'count' } });
  db.setTypedProof('G', 1, judged);
  db.setTypedProof('G', 2, judged);
  return db;
}

test('a number reworded as a judged yes ends with a typed proof or a reason', async () => {
  const db = reworded({ ...gh(), target: { comparison: '>=', number: 1, unit: 'count' } });
  assert.equal(judgedNumbers(db).reworded, 2);
  const dry = await convertOldProofs(db, { ctx: ctx('[1,2,3]') });
  assert.equal(dry.restored + dry.reasoned, 2, 'a dry run lists the rows');
  assert.equal(judgedNumbers(db).reworded, 2, 'and writes nothing');
  db.addCheckIns('G', 1, [{ value: 3, made: 1000, saw: 'three' }]);
  const r = await convertOldProofs(db, { apply: true, ctx: ctx('[1,2,3]') });
  assert.equal(r.restored, 1);
  assert.equal(r.reasoned, 1);
  assert.equal(db.lines('G')[0].proof.source.type, 'github-query');
  assert.equal(db.lines('G')[0].proof.target.number, 1);
  assert.equal(judgedNumbers(db).total, 0);
});

test('the scheduled pass builds a Linear tracker from the descriptor list and comments on it', async () => {
  const { convertPass, convertTracker } = await import('../src/proof-convert.mjs');
  const made = convertTracker({ kind: 'linear', team: 'T', apiKey: 'k' });
  assert.equal(typeof made.comment, 'function');
  assert.equal(convertTracker({ kind: 'local' }), null);
  assert.equal(convertTracker(undefined), null);
  const db = board([gh(), cmd]);
  const seen = [];
  const r = await convertPass(db, () => ({ kind: 'linear', team: 'T', parentJob: 'review' }), { ctx: ctx('[1,2,3]'), build: c => { seen.push(c.kind); return { comment: async () => {} }; } })();
  assert.deepEqual(seen, ['linear']);
  assert.equal(typeof r.stored, 'number');
});

test('a throw in the scheduled pass raises the proofConvert alarm', async () => {
  const { convertPass } = await import('../src/proof-convert.mjs');
  const db = board([gh(), cmd]);
  const pass = convertPass(db, () => { throw new Error('boom'); });
  const real = Date.now; let t = real();
  Date.now = () => t;
  try { for (let i = 0; i < 3; i++) { await assert.rejects(pass(), /boom/); t += 6 * 3600_000; } } finally { Date.now = real; }
  assert.ok(db.alarms().some(a => a.key === 'engine:proofConvert'), JSON.stringify(db.alarms()));
});

// The audit's `still` part: a judged-text proof with a number target, and a typed source with no selector.
const some = { comparison: '>=', number: 1, unit: 'count' };
const ghSome = (select = '') => ({ ...gh(select), target: some });
const judgedNumber = { ...judged, target: { comparison: '>=', number: 3, unit: 'count' } };
const reasonOf = (db, i) => [...(JSON.parse(JSON.stringify(Object.fromEntries(reasonsOf(db, 'G'))))) && reasonsOf(db, 'G').values()][i];

test('a judged-text proof with a number target and no typed source gets a reason that names the source and what code lacks', async () => {
  const db = board([judgedNumber]);
  db.addCheckIns('G', 1, [{ value: 3, made: 1000, saw: 'three' }]);
  assert.equal(judgedNumbers(db).still, 1);
  const r = await convertOldProofs(db, { apply: true, ctx: ctx('[1,2,3]') });
  assert.equal(r.reasoned, 1);
  const why = [...reasonsOf(db, 'G').values()][0];
  assert.match(why, /judged-text/);
  assert.match(why, /selector/);
  assert.deepEqual(db.lines('G')[0].proof.target, judgedNumber.target, 'the number target stays a number');
  assert.equal(db.lines('G')[0].proof.source.type, 'judged-text');
  assert.equal(judgedNumbers(db).total, 0);
});

test('a judged-text number proof that an edit moved off a typed source gets the typed source with a selector for the agent reading', async () => {
  const db = board([ghSome('count:')]);
  db.addCheckIns('G', 1, [{ value: 3, made: 1000, saw: 'three' }]);
  db.setTypedProof('G', 1, judgedNumber);
  assert.equal(typeof db.lines('G')[0].proof.target, 'object');
  const r = await convertOldProofs(db, { apply: true, ctx: ctx('[1,2,3]') });
  const l = db.lines('G')[0];
  assert.equal(r.restored, 1);
  assert.equal(l.proof.source.type, 'github-query');
  assert.equal(l.proof.source.select, 'count:');
  assert.deepEqual(l.proof.target, judgedNumber.target);
  assert.equal(judgedNumbers(db).total, 0);
});

test('a typed proof with no selector gets one that gives the agent reading, or a reason that names the selector', async () => {
  const db = board([ghSome(), ghSome()]);
  db.addCheckIns('G', 1, [{ value: 3, made: 1000, saw: 'three' }]);
  db.addCheckIns('G', 2, [{ value: 9, made: 1000, saw: 'nine' }]);
  assert.equal(judgedNumbers(db).still, 2);
  const dry = await convertOldProofs(db, { ctx: ctx('[1,2,3]') });
  assert.equal(dry.restored + dry.reasoned, 2);
  assert.equal(judgedNumbers(db).still, 2, 'a dry run writes nothing');
  const r = await convertOldProofs(db, { apply: true, ctx: ctx('[1,2,3]') });
  assert.equal(r.restored, 1);
  assert.equal(r.reasoned, 1);
  assert.equal(db.lines('G')[0].proof.source.select, 'count:');
  assert.match([...reasonsOf(db, 'G').values()][0], /github-query source has no selector/);
  assert.equal(judgedNumbers(db).total, 0);
});

test('the still rows are named in the report ticket comment', async () => {
  const db = board([judgedNumber]);
  const posts = [];
  await convertOldProofs(db, { apply: true, ctx: ctx(''), comment: async (t, text) => posts.push({ t, text }) });
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /G line 1: Line 1\. Code lacks: .*judged-text/);
});
