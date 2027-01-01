// The old proof system is gone: the typed proof (src/proof-typed.mjs) is the only proof. No source file holds the
// old text row, its reader, the word lists that guessed a producer, the window and cadence checks, the old states or the passes and
// repair loops built on them, and a line's text never becomes a proof again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { ownProof, isOwnProof } from '../src/line-proof.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PLACES = ['src', 'bin', 'adapters', 'schemas', 'scripts', 'template', 'docs/openapi.json'];
const files = p => (statSync(p).isDirectory() ? readdirSync(p).flatMap(f => files(join(p, f))) : /\.(mjs|js|json|md)$/.test(p) ? [p] : []);
// What the old system was made of. The list of every line a release ever shipped (template/index/shipped-lines.json) is history, so it is not scanned.
const OLD = [
  [/\bProof:\s*(?:Happen|Reach|Hold|Match)\b/, 'a text proof row'],
  [/\b(?:Happen|Reach|Hold|Match)\s*(?:>=|<=|!=|=|<|>)\s*\d/, 'a text proof measure'],
  [/\b(?:readProof|readRow|PROOF_ROW|PROOF_FORM|NEEDS_PROOF|withProofRow|changeProofRows|legacyOf|measureOf)\b/, 'the row reader and writers'],
  [/\b(?:producerFault|cadenceFault|shortRow|POSTED|RUN_ON|PRODUCED_BY|producerPassStep|PRODUCERS_KEY|producerAsk)\b/, 'the producer word lists and the cadence checks'],
  [/\b(?:lineState|lateAt|graceOf|GRACE_MS|proofDue|shortOfTarget|rowFaults|lineProofs)\b/, 'the old state machine'],
  [/['"](?:needs proof|checking|late)['"]/, 'an old state'],
  [/\b(?:prooflate|proofheal|prooflatefix|prooffix):/, 'the late and failed repair loops'],
  [/\b(?:proofAuditStep|cadencePassStep|proofMoveStep|proof-audit\.mjs|proof-move\.mjs)\b/, 'the one-time passes'],
];

test('no source file holds the old proof system', () => {
  const found = [];
  for (const f of PLACES.flatMap(p => files(join(ROOT, p)))) {
    const rel = relative(ROOT, f), text = readFileSync(f, 'utf8');
    for (const [re, what] of OLD) {
      const lines = text.split('\n').filter(l => re.test(l) && rel !== 'template/index/shipped-lines.json');
      for (const l of lines) found.push(`${rel}: ${what}: ${l.trim().slice(0, 120)}`);
    }
  }
  assert.deepEqual(found, []);
});

test('a proof row written in a line\'s text is only text: the line gets only its own judged proof and the text is kept as written', () => {
  const db = open(':memory:');
  const row = 'Proof: Reach >= 3 merged; merges on GitHub; Event pr-merged';
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: `## Done when\n- Three are merged [three]\n  ${row}\n- The page is shown` });
  const [one, two] = db.lines('G');
  // A new line with no proof gets its own judged proof from its words (src/line-proof.mjs), never a typed proof read from the row.
  assert.deepEqual(one.proof, ownProof('G', one), 'the text is never read as a proof');
  assert.deepEqual([one.proof.target, one.proof.trigger, one.proof.source.type], ['yes', { type: 'event', event: 'ticket-done' }, 'judged-text']);
  assert.match(one.detail, /Proof: Reach >= 3 merged/, 'the line keeps its text');
  assert.ok(isOwnProof(two.proof));
  // An old outcome's line with the same row keeps no proof at all.
  db.upsertTicket({ id: 'O', source: 's', job: 'review', intent: 'open', created: 0, body: `## Done when\n- Three are merged [three]\n  ${row}` });
  assert.equal(db.lines('O')[0].proof, null);
  assert.equal(db.lines('O')[0].mark, null);
});
