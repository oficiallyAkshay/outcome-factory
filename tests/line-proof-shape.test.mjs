// GET /api/tickets/:id gives each Done-when line its proof in one shape: the typed proof with its state, lock, check-ins and edits,
// the next check and the parent lines. A line with no proof gives the same fields, empty.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIRST_CLOCK, nextCheckOf } from '../src/proof-schedule.mjs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { validate } from '../src/schema.mjs';
import { readFileSync } from 'node:fs';
import { typedProof } from './fixtures/proof.mjs';

const spec = JSON.parse(readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8'));
// The errors of a value against an openapi component (its allOf parts each checked, as src/schema.mjs has no allOf).
const fits = (name, v) => (spec.components.schemas[name].allOf ?? [spec.components.schemas[name]]).flatMap(part => validate({ components: spec.components, ...part }, v));

const NOW = Date.UTC(2026, 11, 18, 12, 0);
const at9 = d => Date.UTC(2026, 11, d, 9, 0);

test('GET /api/tickets/:id gives each line its typed proof, state, check-ins, next check and parents', async () => {
  const clock = { now: at9(14) };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 'local', title: 'goal', intent: 'open', created: 0 });
  db.readLines('G', [
    { text: 'The page is written', key: 'page' },
    { text: 'The site stays up', key: 'up', rows: 'After: page' },
    { text: 'The feed is read', key: 'feed' },
    { text: 'A user signs up', key: 'signup', rows: 'After: up, feed' },
  ]);
  const up = typedProof({ target: { comparison: '>=', number: 99, unit: 'percent' }, window: { count: 2, unit: 'days', reason: 'the site must stay up' }, trigger: { type: 'clock', at: '09:00' } });
  db.setTypedProof('G', 2, up);
  db.setTypedProof('G', 3, typedProof());
  db.setTypedProof('G', 4, typedProof({ trigger: { type: 'event', event: 'pr-merged' } }));
  db.upsertTicket({ id: 'B', source: 'local', parent: 'G', job: 'build', intent: 'open', title: 'Build the feed', line: 3 });
  clock.now = NOW;
  db.addCheckIns('G', 2, [{ value: 100, made: at9(17) }, { value: 98, made: at9(18) }]);
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  try {
    const t = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/G`)).json();
    const [page, upLine, feed, signup] = t.lines;

    assert.deepEqual({ proof: page.proof, typedProof: page.typedProof, nextCheck: page.nextCheck, parents: page.parents },
      { proof: null, typedProof: null, nextCheck: null, parents: [] }, 'a line with no proof gives the fields, empty');
    assert.equal(page.samples, undefined, 'no samples field');
    assert.equal(page.proofState, undefined, 'no proofState field');

    assert.deepEqual(upLine.proof, up);
    assert.deepEqual(upLine.typedProof.checkIns.map(c => [c.kind, c.value, c.counts]), [['value', 100, true], ['value', 98, true]]);
    assert.equal(upLine.typedProof.state, 'waiting');
    assert.deepEqual([upLine.typedProof.waitsOn, upLine.typedProof.baseline, upLine.typedProof.stalled, upLine.typedProof.goalDate],
      ['target', { value: 100, made: at9(17), beforeWork: true }, null, null]);
    assert.deepEqual([signup.typedProof.waitsOn, feed.typedProof.waitsOn, ...t.lines.map(l => l.pick)], ['first-check', null, null, null, null, null]);
    assert.equal(upLine.nextCheck, NOW + FIRST_CLOCK, 'a daily proof not yet scheduled is read soon after its unlock');
    assert.deepEqual(upLine.parents, [1]);

    assert.deepEqual([feed.locked, feed.waitsFor, feed.typedProof.state, feed.nextCheck], [true, 1, 'locked', null], 'a locked hourly proof read by a model is never due');
    const feedDaily = typedProof({ trigger: { type: 'clock', at: '09:00' } });
    assert.equal(nextCheckOf(db, 'G', { ...feed, proof: feedDaily }).kind, 'clock', 'a locked daily proof is still read on its clock');

    assert.equal(signup.typedProof.state, 'waiting');
    assert.equal(signup.nextCheck, null, 'an event proof is checked when its event comes, on no clock');
    assert.deepEqual(signup.parents, [2, 3]);

    const route = spec.paths['/api/tickets/{id}'].get.responses['200'].content['application/json'].schema.allOf[1].properties;
    assert.equal(route.lines.items.$ref, '#/components/schemas/LineProof', 'openapi.json gives the route its line shape');
    for (const l of t.lines) assert.deepEqual(fits('LineProof', l), [], `line ${l.line} fits LineProof in openapi.json`);
    for (const l of t.lines.filter(x => x.typedProof)) assert.deepEqual(fits('TypedProofView', l.typedProof), [], `line ${l.line}'s typed proof fits TypedProofView`);
    assert.notDeepEqual(fits('TypedProofView', { ...upLine.typedProof, state: 'late' }), [], 'the schema refuses a state it does not name');
    assert.notDeepEqual(fits('TypedProofView', { ...upLine.typedProof, state: 'not met' }), [], 'not met is no proof state');
  } finally { srv.close(); }
});
