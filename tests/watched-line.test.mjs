// A watched line (src/filing-check.mjs watchedLine): a Done-when line whose proof has a source, with every other line met or its proof
// marked watchOnly, needs no session ticket. It reads "Watching: <what>, next look <time>", never "Not fully filed", holds neither the
// outcome's look nor its review, and the outcome closes as usual once the proof is met. A line with no ticket and no proof still holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { countProofs } from '../src/proof-read.mjs';
import { nextCheckOf } from '../src/proof-schedule.mjs';
import { proofFaults } from '../src/proof-typed.mjs';
import { checkFiling, unservedLines, watchedLine, watchingText, NOT_FILED } from '../src/filing-check.mjs';
import { holdReason } from '../src/router.mjs';
import { createApi } from '../src/api.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { typedProof } from './fixtures/proof.mjs';

process.env.TZ = 'UTC'; // clock texts are in the machine's zone (src/time.mjs)

const T0 = Date.UTC(2026, 11, 20, 15);
const BODY = '## Done when\n- Ship the editor\n  The editor ships.\n- Merges are read\n  Another person merges the pull requests.';
const live = { streamOf: () => ({ id: 's', mode: 'live' }), repos: ['r'] };

function world({ proof = true, met = true } = {}) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Parent: desk goal', body: BODY, repo: 'r' });
  db.upsertTicket({ id: 'G-1', source: 's', parent: 'G', job: 'build', intent: met ? 'closed' : 'open', title: 'Build the editor', line: 1, repo: 'r', labels: ['repo:r'] });
  if (met) db.judgeLines('G', 'r0', [{ line: 1, state: 'met', value: 'yes', method: 'review' }]);
  if (proof) db.setTypedProof('G', 2, typedProof({ target: { comparison: '>=', number: 3, unit: 'count' }, measure: 'pull requests merged by another person' }));
  return { db, clock, adapters: { tracker: local({ db }) } };
}
const filing = db => checkFiling(db.ticket('G'), db.children('G'), { ...live, rows: db.lines('G') });

test('an outcome whose last open line has a scheduled proof and no ticket reads as watching, and closes when the proof is met', async () => {
  const { db, adapters } = world();
  assert.deepEqual(unservedLines(db.lines('G'), db.children('G')), [], 'the watched line needs no session ticket');
  assert.equal(holdReason(db, db.ticket('G')), null, 'nothing holds its look or review');
  const c = filing(db);
  assert.equal(c.ok, true, JSON.stringify(c.faults));
  assert.equal(c.lines[1].reason.code, 'watching');
  const l = db.lines('G')[1], next = nextCheckOf(db, 'G', l);
  assert.equal(next.kind, 'clock');
  assert.match(watchingText(l, next), /^Watching: pull requests merged by another person, next look \d{1,2}:\d{2} [AP]M on \d{1,2} [A-Z][a-z]{2}(?: \d{4})?$/);
  const read = await countProofs(db, 'G#proof-1', db.ticket('G'), { due: { proofs: [{ line: 2 }] }, read: { checkIns: [{ line: 2, value: 3 }] } }, adapters);
  assert.deepEqual(read.met, [2]);
  assert.equal(watchedLine(db.lines('G')[1], db.lines('G')), false, 'a met line is no longer watched');
  const out = await builtins(adapters).code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {},
    outputs: { review: { status: 'done', result: 'both lines hold', verdict: 'met', lines: [1, 2].map(line => ({ line, result: 'met', value: 'yes', evidence: 'read' })) } } });
  assert.equal(out.verdict, 'met', 'the review closes the outcome as usual');
});

test('an open line with no ticket and no proof still reads "Not fully filed" and starts nothing', () => {
  const { db } = world({ proof: false });
  const hold = holdReason(db, db.ticket('G'));
  assert.equal(hold.code, 'unfiled');
  assert.equal(hold.text, `${NOT_FILED}: line 2 has no session ticket`);
  const c = filing(db);
  assert.equal(c.ok, false);
  assert.equal(c.text, NOT_FILED);
  assert.deepEqual(c.lines.map(l => l.reason?.code ?? null), [null, 'not-filed']);
});

test('a proof beside open work is watched only when the filing marks it watchOnly', () => {
  const plain = world({ met: false });
  assert.deepEqual(unservedLines(plain.db.lines('G'), plain.db.children('G')), [2], 'work may still make it true: it needs a ticket');
  assert.equal(holdReason(plain.db, plain.db.ticket('G')).code, 'unfiled');
  const marked = world({ met: false, proof: false });
  marked.db.setTypedProof('G', 2, typedProof({ watchOnly: true }));
  assert.deepEqual(unservedLines(marked.db.lines('G'), marked.db.children('G')), []);
  assert.deepEqual(filing(marked.db).faults.filter(f => f.rule === 'line-ticket'), []);
  assert.deepEqual(proofFaults(typedProof({ watchOnly: true })), []);
  assert.deepEqual(proofFaults(typedProof({ watchOnly: 'yes' })).map(f => f.field), ['watchOnly']);
});

test('the API gives a watched line its watching text with its next look', async () => {
  const { db } = world();
  const srv = createApi(db).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const t = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/G`)).json();
    const l = t.lines.find(x => x.line === 2);
    assert.equal(l.reason.code, 'watching');
    assert.match(l.reason.text, /^Watching: pull requests merged by another person, next look \d{1,2}:\d{2} [AP]M on \d{1,2} [A-Z][a-z]{2}(?: \d{4})?$/);
    assert.ok(!(t.filing?.lines ?? []).includes(2), 'the watched line is not at fault in the filing');
  } finally { srv.close(); }
});
