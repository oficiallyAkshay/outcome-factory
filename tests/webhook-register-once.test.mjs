import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register, secrets } from '../src/webhooks.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

test('register twice with one team failing leaves one webhook per team and a saved secret', async () => {
  const cfg = { db: join(mkdtempSync(join(tmpdir(), 'of-hooks-')), 'work.db'), webhooks: { publicUrl: 'https://engine.example.test' }, adapters: {} };
  const hooks = []; let failB = true, n = 0;
  const fetchImpl = async (_u, init) => {
    const { query, variables: v } = JSON.parse(init.body); let data;
    if (/teams\(/.test(query)) data = { teams: { nodes: [{ id: `id-${v.k}` }] } };
    else if (/webhooks\(/.test(query)) data = { webhooks: { nodes: hooks.map(h => ({ id: h.id, url: h.url, team: { id: h.teamId } })) } };
    else if (/webhookUpdate/.test(query)) { hooks.find(h => h.id === v.id).secret = v.input.secret; data = { webhookUpdate: { success: true } }; }
    else {
      if (v.input.teamId === 'id-B' && failB) return new Response(JSON.stringify({ errors: [{ message: 'team B refused' }] }), { status: 200 });
      hooks.push({ id: `h${++n}`, ...v.input }); data = { webhookCreate: { success: true } };
    }
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  const tracker = linear({ apiKey: 'k', team: ['A', 'B'], fetchImpl });
  await assert.rejects(register(cfg, { tracker }), /team B refused/);
  const pending = secrets(cfg).linearPending;
  assert.match(pending, /^[0-9a-f]{64}$/, 'the secret the made webhook signs with is saved');
  assert.equal(hooks[0].secret, pending);
  failB = false;
  assert.deepEqual(await register(cfg, { tracker }), ['linear']);
  assert.deepEqual(hooks.map(h => h.teamId).sort(), ['id-A', 'id-B'], 'one webhook per team');
  assert.ok(hooks.every(h => h.secret === pending), 'every webhook signs with the saved secret');
  const s = secrets(cfg);
  assert.equal(s.linear, pending);
  assert.equal(s.linearPending, undefined);
  await register(cfg, { tracker });
  assert.equal(hooks.length, 2, 'a third run makes no more');
});
