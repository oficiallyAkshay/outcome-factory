// GET /api/tickets/:id gives each Done-when line its proof in one shape: the spec, the samples, the proof state (late and failed
// apart), the next check and the parent lines. A line with no proof gives the same fields, empty.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { GRACE_MS } from '../src/proof.mjs';
import { validate } from '../src/schema.mjs';
import { readFileSync } from 'node:fs';

const spec = JSON.parse(readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8'));
// The errors of a value against an openapi component (its allOf parts each checked, as src/schema.mjs has no allOf).
const fits = (name, v) => (spec.components.schemas[name].allOf ?? [spec.components.schemas[name]]).flatMap(part => validate({ components: spec.components, ...part }, v));

const NOW = Date.UTC(2026, 11, 18, 12, 0), DAY = 86_400_000;
const at9 = d => Date.UTC(2026, 11, d, 9, 0);

test('GET /api/tickets/:id gives each line its proof spec, samples, state, next check and parents', async () => {
  const clock = { now: at9(14) };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 'local', title: 'goal', intent: 'open' });
  db.readLines('G', [
    { text: 'The page is written', key: 'page' },
    { text: 'The site stays up', key: 'up', rows: 'Proof: Hold >= 99 %; 2 days; uptime-check; Clock daily 09:00\nAfter: page' },
    { text: 'The feed is read', key: 'feed', rows: 'Proof: Hold >= 1; 2 days; feed-reader; Clock daily 09:00' },
    { text: 'A user signs up', key: 'signup', rows: 'Proof: Happen >= 1; 1 days; signups; Event user.signup\nAfter: up, feed' },
  ]);
  db.addSamples('G', 3, [{ value: 4, made: at9(14) }]); // read on the 14th, no look since
  clock.now = NOW;
  db.addSamples('G', 2, [{ value: 100, made: at9(17) }, { value: 98, made: at9(18) }]);
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  try {
    const t = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/G`)).json();
    const [page, up, feed, signup] = t.lines;

    assert.deepEqual({ proof: page.proof, samples: page.samples, proofState: page.proofState, nextCheck: page.nextCheck, parents: page.parents },
      { proof: null, samples: [], proofState: null, nextCheck: null, parents: [] }, 'a line with no proof gives the fields, empty');

    assert.equal(up.proof.kind, 'Hold');
    assert.deepEqual(up.proof.trigger, { type: 'Clock', schedule: { every: 1, unit: 'day', at: '09:00', day: null } });
    assert.deepEqual(up.samples, [{ value: 100, made: at9(17), source: 'uptime-check', got: NOW }, { value: 98, made: at9(18), source: 'uptime-check', got: NOW }]);
    assert.equal(up.proofState.state, 'failed');
    assert.equal(up.proofState.needed, 2);
    assert.match(up.proofState.reason, /gave 98, not >= 99/);
    assert.equal(up.nextCheck, at9(19) + GRACE_MS);
    assert.deepEqual(up.parents, [1]);

    assert.equal(feed.proofState.state, 'late', 'late is its own state, apart from failed');
    assert.match(feed.proofState.reason, /no reading since/);
    assert.equal(feed.nextCheck, at9(19) + GRACE_MS);

    assert.equal(signup.proof.trigger.type, 'Event');
    assert.equal(signup.proofState.state, 'needs proof');
    assert.equal(signup.nextCheck, null, 'an Event line is checked when its event comes, on no clock');
    assert.deepEqual(signup.parents, [2, 3]);
    assert.ok(NOW - at9(14) > 3 * DAY);

    const route = spec.paths['/api/tickets/{id}'].get.responses['200'].content['application/json'].schema.allOf[1].properties;
    assert.equal(route.lines.items.$ref, '#/components/schemas/LineProof', 'openapi.json gives the route its line shape');
    for (const l of t.lines) assert.deepEqual(fits('LineProof', l), [], `line ${l.line} fits LineProof in openapi.json`);
    assert.notDeepEqual(fits('LineProof', { ...up, proofState: { state: 'late and failed' } }), [], 'the schema refuses a state it does not name');
  } finally { srv.close(); }
});
