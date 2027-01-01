// Every line of a new outcome gives a typed proof or a short reason (src/proof-write.mjs coverFaults): the plan check, the draft check, a
// goal and the planner read one rule, and `proof audit` lists each open line that has neither, apart from its count of faults.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { coverFaults, reasonsFaults, uncoveredFaults, writeProofs, writeReasons } from '../src/proof-write.mjs';
import { auditProofs, auditLines, bareLines } from '../src/proof-check.mjs';
import { draftProblems } from '../scripts/check-filing.mjs';
import { cleanPlan } from '../src/planner.mjs';

const PAGE = { measure: 'the page is reachable', target: 'yes', window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'web-page', url: 'https://example.test/', read: 'the title', select: 'field:count' }, readOn: 'anywhere' };
const rows = ['One', 'Two', 'Three'].map((text, i) => ({ line: i + 1, text }));

test('a line with neither a proof nor a reason is named with both ways to fix it; a proof or a reason covers it', () => {
  const f = coverFaults([{ line: 1, proof: PAGE }], [{ line: 2, reason: 'A test shows it.' }], rows);
  assert.equal(f.length, 1);
  assert.match(f[0], /^line 3 \("Three"\) has no proof and no reason: give a typed proof .*outcome\.proofs.*outcome\.reasons/);
  assert.deepEqual(coverFaults([{ line: 1, proof: PAGE }, { line: 2, proof: PAGE }], [{ line: 3, reason: 'ok' }], rows), []);
  assert.equal(uncoveredFaults(undefined, undefined, 2).length, 2);
});

test('a bad reason is refused: empty, too long, unknown line, given twice, not a list', () => {
  const f = reasonsFaults([{ line: 1, reason: '' }, { line: 9, reason: 'x' }, { line: 2, reason: 'y'.repeat(300) }, { line: 2, reason: 'z' }], 3);
  assert.equal(f.length, 4);
  assert.match(f[0], /line 1 has an empty reason/);
  assert.match(f[1], /line 9 is not a Done-when line/);
  assert.match(f[2], /longer than 200/);
  assert.match(f[3], /line 2 has a reason already/);
  assert.deepEqual(reasonsFaults('no', 3), ['reasons is not a list of { line, reason }']);
});

const DRAFT = '## Done when\n\n- [ ] Waits are visible\n      A ticket held by a blocker shows what it waits on.\n- [ ] Questions are named\n      A ticket waiting on you shows its question.\n';
test('the draft check refuses a line with neither, and takes a ```reasons or ```proofs block for it', () => {
  const bare = draftProblems(DRAFT);
  assert.equal(bare.filter(p => /has no proof and no reason/.test(p)).length, 2);
  const block = `${DRAFT}\n\`\`\`reasons\n[{"line":1,"reason":"A test shows it."},{"line":2,"reason":"A test shows it too."}]\n\`\`\`\n`;
  assert.deepEqual(draftProblems(block), []);
  const half = `${DRAFT}\n\`\`\`reasons\n[{"line":1,"reason":"A test shows it."}]\n\`\`\`\n`;
  assert.match(draftProblems(half).join('\n'), /line 2 \("Questions are named"\) has no proof and no reason/);
  assert.match(draftProblems(`${DRAFT}\n\`\`\`reasons\nnot json\n\`\`\`\n`).join('\n'), /the reasons block is not JSON/);
});

test('a goal with a line that has neither is refused with 400, and a goal with a reason is filed and keeps the reason', async () => {
  const db = open(), tracker = local({ db });
  const srv = createApi(db, { tracker, lanes: [{ id: 'rest', catchAll: true, slots: 1 }], repos: {}, token: 'made-up', log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const post = async b => { const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/goals`, { method: 'POST', headers: { authorization: 'Bearer made-up', 'content-type': 'application/json' }, body: JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };
  try {
    const text = 'Waits are visible\n\n## Done when\n\n- Waits are visible\n      A blocked ticket shows what it waits on.';
    const no = await post({ text });
    assert.equal(no.status, 400);
    assert.match(JSON.stringify(no.body), /has no proof and no reason/);
    const yes = await post({ text, reasons: [{ line: 1, reason: 'A test of the card shows it.' }] });
    assert.equal(yes.status, 201);
  } finally { srv.close(); }
});

test('the planner names a new line that has neither, and keeps a reason it was given', () => {
  const out = cleanPlan({ reply: 'ok', lines: ['A', 'B'], reasons: [{ line: 1, reason: 'A test shows it.' }], plan: [] });
  assert.deepEqual(out.reasons, [{ line: 1, reason: 'A test shows it.' }]);
  assert.equal(out.refused.length, 1);
  assert.match(out.refused[0], /line 2 \("B"\) has no proof and no reason/);
});

test('proof audit lists each open line with neither as its own rows, and the last line stays the count of faults alone', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', created: 0 /* old data: lines with no proof (src/line-proof.mjs) */, intent: 'open', title: 'Goal', body: '## Done when\n- Page is live\n- Code is merged\n- Old line' });
  writeProofs(db, 'G', [{ line: 1, proof: PAGE }]);
  writeReasons(db, 'G', [{ line: 2, reason: 'A test shows it.' }], ['Page is live', 'Code is merged', 'Old line']);
  const bare = bareLines(db);
  assert.deepEqual(bare.map(b => [b.outcome, b.line, b.text]), [['G', 3, 'Old line']]);
  const out = auditLines(await auditProofs(db, {}), bare);
  assert.equal(out.length, 2);
  assert.match(out[0], /^open\tG\tline 3\tOld line\thas no proof and no reason\tfix: /);
  assert.equal(out.at(-1), '0', 'the last line is the count of faults alone');
});
