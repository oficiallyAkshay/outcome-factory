import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { cleanPlan } from '../src/planner.mjs';

async function serve(opts) {
  const srv = createApi(open(), opts).listen(0);
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}
const ask = (base, body) => fetch(`${base}/api/planner`, { method: 'POST', body: JSON.stringify(body) });
const input = { outcome: { title: 'Faster pages', lines: ['Pages load in 2 s'] }, message: 'make them fast', history: [{ text: 'Hi' }, { me: true, text: 'make them fast' }] };
const jobs = ['build', 'research', 'review'];

test('the planner answers with a clean reply, lines and plan from one agent call', async () => {
  const prompts = [];
  const good = {
    reply: 'How fast is fast enough?', suggestions: ['Under 1 s?'], title: 'Faster pages',
    lines: ['Pages load in 2 s', 'The slowest 5% of pages load in under 1 s'],
    plan: [{ text: 'Measure today', after: [], job: 'research', est: '30 min' }, { text: 'Fix the slowest page', after: [1, 9], job: 'nonsense', est: '1 h' }, { text: '', after: [] }],
    lessons: ['Measure before you change'],
  };
  const { srv, base } = await serve({ jobs, agent: { complete: async p => { prompts.push(p); return `Here you go:\n${JSON.stringify(good)}`; } } });
  const r = await ask(base, input);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /make them fast/);
  assert.equal(j.reply, 'How fast is fast enough?');
  assert.deepEqual(j.lines, ['The slowest 5% of pages load in under 1 s']); // the existing line is not added again
  assert.deepEqual(j.plan.map(s => [s.text, s.after, s.job]), [['Measure today', [], 'research'], ['Fix the slowest page', [1], 'build']]);
  assert.deepEqual(j.suggestions, ['Under 1 s?']);
  assert.equal(j.title, 'Faster pages');
  assert.deepEqual(j.lessons, ['Measure before you change']);
  await new Promise(r => srv.close(r));
});

test('the planner caps long lists', () => {
  const out = cleanPlan({ reply: 'ok', lines: Array.from({ length: 20 }, (_, i) => `line ${i}`), plan: Array.from({ length: 20 }, (_, i) => ({ text: `step ${i}`, after: i ? [i] : [], job: 'build' })), suggestions: ['a', 'b', 'c', 'd', 'e'] }, { jobs });
  assert.equal(out.lines.length, 5);
  assert.equal(out.plan.length, 8);
  assert.equal(out.suggestions.length, 3);
});

test('the planner answers 502 when the agent sends bad JSON or fails', async () => {
  const bad = await serve({ agent: { complete: async () => 'I cannot do that' } });
  const r = await ask(bad.base, input);
  assert.equal(r.status, 502);
  assert.ok((await r.json()).error);
  await new Promise(r => bad.srv.close(r));
  const none = await serve({ agent: { complete: async () => '{"lines":["x"]}' } });
  assert.equal((await ask(none.base, input)).status, 502); // no reply field
  await new Promise(r => none.srv.close(r));
  const boom = await serve({ agent: { complete: async () => { throw new Error('timed out'); } } });
  const b = await ask(boom.base, input);
  assert.equal(b.status, 502);
  const bj = await b.json();
  assert.match(bj.error, /timed out/);
  assert.equal(bj.code, 'bad_gateway');
  await new Promise(r => boom.srv.close(r));
});

test('the planner answers 501 with no agent and 400 with no message', async () => {
  const { srv, base } = await serve({});
  const r = await ask(base, input);
  assert.equal(r.status, 501);
  assert.deepEqual(await r.json(), { error: 'no agent configured', code: 'not_implemented' }); // changed: the body now carries the documented code
  await new Promise(r => srv.close(r));
  const ok = await serve({ agent: { complete: async () => '{}' } });
  assert.equal((await ask(ok.base, { outcome: {} })).status, 400);
  await new Promise(r => ok.srv.close(r));
});

test('the planner needs the token like other POST routes', async () => {
  const { srv, base } = await serve({ token: 's3', agent: { complete: async () => '{"reply":"hi"}' } });
  assert.equal((await ask(base, input)).status, 401);
  const r = await fetch(`${base}/api/planner`, { method: 'POST', headers: { authorization: 'Bearer s3' }, body: JSON.stringify(input) });
  assert.equal(r.status, 200);
  await new Promise(r => srv.close(r));
});
