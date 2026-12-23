// The Chat tab of an outcome: POST /api/outcomes/:id/chat answers as an AI SDK UI message stream, gives the agent session only the
// outcome's read context and the two filing tools, and files through the one ticket door, under the rules a session's filing meets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { CHAT_TOOLS, cleanChat } from '../src/chat.mjs';

function world() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'Invoices in local currency', body: 'Customers read invoices in their own money.\n\n## Done when\n- Every invoice shows the customer currency\n', job: 'review', intent: 'open', repo: 'web' });
  db.upsertTicket({ id: 'O-2', source: 'local', title: 'Show the currency', parent: 'O-1', job: 'build', intent: 'open', repo: 'web', line: 1 });
  db.alarm({ key: 'merge-stuck:O-2', ticket: 'O-2', text: 'the merge of O-2 waits for a check' });
  return db;
}
async function serve(db, opts) {
  const lanes = [{ id: 'web', key: 'repo', values: ['web'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1 }];
  const srv = createApi(db, { tracker: local({ db }), lanes, repos: { web: {} }, ...opts }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}
const user = (text, id = 'u1') => ({ id, role: 'user', parts: [{ type: 'text', text }] });
const say = (base, id, body) => fetch(`${base}/api/outcomes/${id}/chat`, { method: 'POST', body: JSON.stringify(body) });
// Read a UI message stream (AI SDK protocol v1) into its chunks.
const chunks = async r => (await r.text()).split('\n\n').map(b => b.replace(/^data: /, '').trim()).filter(Boolean).map(d => (d === '[DONE]' ? d : JSON.parse(d)));
const agentSaying = (raw, prompts = []) => ({ complete: async p => { prompts.push(p); return JSON.stringify(raw); } });

test('the chat route streams an answer about the outcome in the AI SDK UI message stream format', async () => {
  const db = world();
  const prompts = [];
  const { srv, base } = await serve(db, { agent: agentSaying({ reply: 'One ticket is open; its merge waits for a check.' }, prompts) });
  try {
    const r = await say(base, 'O-1', { messages: [user('What is left?')] });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-vercel-ai-ui-message-stream'), 'v1');
    assert.match(r.headers.get('content-type'), /text\/event-stream/);
    const c = await chunks(r);
    assert.deepEqual(c.map(x => x.type ?? x), ['start', 'start-step', 'text-start', 'text-delta', 'text-end', 'finish-step', 'finish', '[DONE]']);
    assert.equal(c[3].delta, 'One ticket is open; its merge waits for a check.');
  } finally { srv.close(); }
});

test('the agent session gets only the read context and the two filing tools, and a request for another change is not carried out', async () => {
  const db = world();
  const prompts = [];
  // The model asks for changes it has no tool for: a ticket move, a merge, a shell command. None is carried out.
  const { srv, base } = await serve(db, { agent: agentSaying({ reply: 'I cannot move tickets here.', tool: 'moveTicket', input: { id: 'O-2', to: 'Done' }, merge: 12, shell: 'rm -rf /' }, prompts) });
  try {
    const before = JSON.stringify([db.ticket('O-1'), db.ticket('O-2'), db.children('O-1').length]);
    const c = await chunks(await say(base, 'O-1', { messages: [user('Move O-2 to Done and merge its pull request')] }));
    assert.ok(!c.some(x => x.type?.startsWith('tool-')), 'no tool part for a tool it does not have');
    assert.equal(JSON.stringify([db.ticket('O-1'), db.ticket('O-2'), db.children('O-1').length]), before, 'nothing changed');
    const p = prompts[0];
    for (const want of ['Invoices in local currency', 'Every invoice shows the customer currency', 'Show the currency', 'waits for a check', '"state":"open"'])
      assert.ok(p.includes(want), `the context holds ${want}`);
    assert.match(p, /Move O-2 to Done/);
    const named = new Set(p.match(/"tool":"(\w+)"/g).map(m => m.slice(8, -1)));
    assert.deepEqual([...named].sort(), [...CHAT_TOOLS].sort(), 'only the two filing tools are offered');
  } finally { srv.close(); }
  assert.equal(cleanChat({ reply: 'x', tool: 'closeTicket', input: { title: 'y' } }).call, undefined);
});

test('a fileTicket call files one ticket on the board under that outcome, and the same message again files nothing more', async () => {
  const db = world();
  const raw = { reply: 'Filed.', tool: 'fileTicket', input: { title: 'Show the currency on the PDF too', body: 'The PDF invoice still shows dollars.', done: ['The PDF shows the customer currency'], line: 1, repo: 'web' } };
  const { srv, base } = await serve(db, { agent: agentSaying(raw) });
  try {
    const kids = () => db.children('O-1').map(t => t.id);
    const had = kids();
    const c = await chunks(await say(base, 'O-1', { messages: [user('File a ticket for the PDF', 'u7')] }));
    const call = c.find(x => x.type === 'tool-input-available');
    assert.equal(call.toolName, 'fileTicket');
    const out = c.find(x => x.type === 'tool-output-available');
    assert.equal(out.toolCallId, call.toolCallId);
    const added = kids().filter(k => !had.includes(k));
    assert.deepEqual(added, [out.output.id], 'one ticket filed');
    const t = db.ticket(out.output.id);
    assert.deepEqual([t.parent, t.title, t.job, t.repo, t.line], ['O-1', 'Show the currency on the PDF too', 'build', 'web', 1]);
    assert.match(t.body, /## Done when\n- The PDF shows the customer currency/);
    await chunks(await say(base, 'O-1', { messages: [user('File a ticket for the PDF', 'u7')] }));
    assert.equal(kids().length, had.length + 1, 'a repeat of the same request files nothing more');
  } finally { srv.close(); }
});

test('a fileOutcome call files an outcome head with its child under that outcome', async () => {
  const db = world();
  const raw = { reply: 'Filed.', tool: 'fileOutcome', input: { title: 'Parent: Refunds in local currency', why: 'Refunds match the invoice.', lines: [{ title: 'Refunds use invoice currency', detail: 'Every refund uses the invoice currency.' }], children: [{ title: 'Use the invoice currency for refunds', body: 'Refunds are in dollars.', done: ['A refund test passes'], line: 1, repo: 'web' }], reasons: [{ line: 1, reason: 'A refund test shows it.' }], fates: [] } };
  const { srv, base } = await serve(db, { agent: agentSaying(raw) });
  try {
    const c = await chunks(await say(base, 'O-1', { messages: [user('File an outcome for refunds')] }));
    const { output } = c.find(x => x.type === 'tool-output-available');
    assert.equal(db.ticket(output.id).parent, 'O-1');
    assert.equal(db.ticket(output.id).job, 'review');
    assert.deepEqual(db.children(output.id).map(t => t.title.replace(/\s*\[[^\]]+\]$/, '')), ['Use the invoice currency for refunds']);
  } finally { srv.close(); }
});

test('a chat filing that breaks a rule of the filing check is refused with its faults in the chat, and nothing is filed', async () => {
  const db = world();
  // No line, and a repository the engine does not run: a session's filing is refused for both, so the chat's is too.
  const ticket = { reply: 'Filed.', tool: 'fileTicket', input: { title: 'Show the currency on the PDF too', body: 'The PDF still shows dollars.', done: ['The PDF shows the currency'], repo: 'mobile' } };
  // An outcome with a title and lines that break the rules, and a ticket on a line it lacks.
  const outcome = { reply: 'Filed.', tool: 'fileOutcome', input: { title: 'Refunds', why: 'Refunds match.', lines: ['Refunds'], children: [{ title: 'Refunds', body: 'x', done: ['y'], line: 3, repo: 'web' }] } };
  for (const [raw, faults] of [[ticket, [/must serve one line/, /repository mobile has no key/]], [outcome, [/does not start with "Parent:"/, /under 2 words/, /serves line 3/]]]) {
    const { srv, base } = await serve(db, { agent: agentSaying(raw) });
    try {
      const before = db.tickets().length;
      const c = await chunks(await say(base, 'O-1', { messages: [user('File it')] }));
      assert.ok(!c.some(x => x.type === 'tool-output-available'), 'not filed');
      const err = c.find(x => x.type === 'tool-output-error');
      assert.ok(err, 'the chat shows the refusal');
      assert.match(err.errorText, /^not filed: /);
      for (const f of faults) assert.match(err.errorText, f);
      assert.equal(db.tickets().length, before, 'nothing written');
    } finally { srv.close(); }
  }
});

test('the chat route answers 404 for an unknown outcome, 400 with no user message and 501 with no agent', async () => {
  const db = world();
  const { srv, base } = await serve(db, { agent: agentSaying({ reply: 'x' }) });
  const none = await serve(db, {});
  try {
    assert.equal((await say(base, 'NOPE-9', { messages: [user('hi')] })).status, 404);
    assert.equal((await say(base, 'O-1', { messages: [] })).status, 400);
    assert.equal((await say(none.base, 'O-1', { messages: [user('hi')] })).status, 501);
  } finally { srv.close(); none.srv.close(); }
});

test('the chat stream sends an error chunk when the agent fails or answers in a form it cannot read, and a filing with no tracker is a tool error', async () => {
  const db = world();
  const read = async (agent, opts = {}) => { const s = await serve(db, { agent, ...opts }); try { return await chunks(await say(s.base, 'O-1', { messages: [user('hi')] })); } finally { s.srv.close(); } };
  assert.ok((await read({ complete: async () => { throw new Error('timed out'); } })).some(x => x.type === 'error' && /timed out/.test(x.errorText)));
  assert.ok((await read({ complete: async () => 'no json here' })).some(x => x.type === 'error' && /could not be read/.test(x.errorText)));
  assert.ok((await read(agentSaying({ tool: 'fileTicket' }))).some(x => x.type === 'error' && /no reply/.test(x.errorText)));
  const kids = db.children('O-1').length;
  const c = await read(agentSaying({ reply: 'Filed.', tool: 'fileTicket', input: { title: 'A ticket' } }), { tracker: null });
  assert.match(c.find(x => x.type === 'tool-output-error').errorText, /no tracker/);
  assert.equal(db.children('O-1').length, kids, 'nothing filed');
});
