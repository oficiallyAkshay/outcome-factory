import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { cleanIntake, intakeChunks, historyOf } from '../src/planner.mjs';

async function serve(opts) {
  const srv = createApi(open(), opts).listen(0);
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}
const jobs = ['build', 'research', 'review'];
const user = text => ({ id: `u${text.length}`, role: 'user', parts: [{ type: 'text', text }] });
const say = (base, body) => fetch(`${base}/api/planner/stream`, { method: 'POST', body: JSON.stringify(body) });
// Read a UI message stream (AI SDK protocol v1) into its chunks.
const chunks = async r => (await r.text()).split('\n\n').map(b => b.replace(/^data: /, '').trim()).filter(Boolean).map(d => (d === '[DONE]' ? d : JSON.parse(d)));

test('intake asks one question with choices while the outcome is unclear, as an askQuestion tool part', async () => {
  const prompts = [];
  const raw = { reply: 'Got it.', ask: { question: 'Who reads the invoices?', choices: ['Customers', 'The finance team', 'Both', 'Other', 'Extra'] } };
  const { srv, base } = await serve({ jobs, agent: { complete: async p => { prompts.push(p); return JSON.stringify(raw); } } });
  const r = await say(base, { outcome: {}, messages: [user('invoices in their own currency')] });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-vercel-ai-ui-message-stream'), 'v1');
  assert.match(r.headers.get('content-type'), /text\/event-stream/);
  const c = await chunks(r);
  assert.deepEqual(c.map(x => x.type ?? x), ['start', 'start-step', 'text-start', 'text-delta', 'text-end', 'tool-input-available', 'finish-step', 'finish', '[DONE]']);
  assert.equal(c[3].delta, 'Got it.');
  const tool = c[5];
  assert.equal(tool.toolName, 'askQuestion');
  assert.equal(tool.input.question, 'Who reads the invoices?');
  assert.equal(tool.input.choices.length, 4, 'at most four choices');
  assert.match(prompts[0], /invoices in their own currency/);
  assert.match(prompts[0], /one question/i);
  await new Promise(r => srv.close(r));
});

test('intake proposes the outcome once it is clear: title, measurable lines and a plan, as a proposeOutcome tool part', () => {
  const out = cleanIntake({ reply: 'Here is the outcome.', propose: { title: 'Invoices in local currency', lines: ['Every invoice shows the customer currency', ''], plan: [{ text: 'Find the currency per customer', after: [], job: 'research' }, { text: 'Show it on invoices', after: [1, 7], job: 'x' }] } }, { jobs });
  assert.equal(out.ask, undefined);
  assert.equal(out.propose.title, 'Invoices in local currency');
  assert.deepEqual(out.propose.lines, ['Every invoice shows the customer currency']);
  assert.deepEqual(out.propose.plan.map(s => [s.text, s.after, s.job]), [['Find the currency per customer', [], 'research'], ['Show it on invoices', [1], 'build']]);
  const c = intakeChunks(out, 'm1');
  assert.equal(c.find(x => x.type === 'tool-input-available').toolName, 'proposeOutcome');
  assert.equal(cleanIntake({ ask: { question: 'x' } }, { jobs }), null, 'no reply: not usable');
  assert.equal(cleanIntake({ reply: 'hi' }, { jobs }).ask, undefined, 'a plain reply is allowed');
});

test('the chat history reads text parts and answered questions from UI messages', () => {
  const h = historyOf([
    user('make invoices local'),
    { id: 'a', role: 'assistant', parts: [{ type: 'text', text: 'Sure.' }, { type: 'tool-askQuestion', toolCallId: 't1', state: 'output-available', input: { question: 'Who reads them?', choices: ['Customers'] }, output: { answer: 'Customers' } }] },
    user('and fast'),
  ]);
  assert.deepEqual(h, [{ me: true, text: 'make invoices local' }, { text: 'Sure.' }, { text: 'Question: Who reads them?' }, { me: true, text: 'Customers' }, { me: true, text: 'and fast' }]);
});

test('the stream route sends an error chunk when the agent fails, 501 with no agent, 400 with no user message', async () => {
  const boom = await serve({ agent: { complete: async () => { throw new Error('timed out'); } } });
  const c = await chunks(await say(boom.base, { messages: [user('x')] }));
  assert.ok(c.some(x => x.type === 'error' && /timed out/.test(x.errorText)));
  await new Promise(r => boom.srv.close(r));
  const none = await serve({});
  assert.equal((await say(none.base, { messages: [user('x')] })).status, 501);
  await new Promise(r => none.srv.close(r));
  const ok = await serve({ agent: { complete: async () => '{}' } });
  assert.equal((await say(ok.base, { messages: [] })).status, 400);
  await new Promise(r => ok.srv.close(r));
});
