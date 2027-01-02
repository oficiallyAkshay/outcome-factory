// A RESULT line of the wrong shape goes back to the same agent session with the reason, and the agent sends it again with nothing
// redone. Only a repeat reaches the owner, on the ticket's own question: a shape fault never waits on another ticket's question.
// OSS-2709 lost a finished 2-hour run to one RESULT line whose "result" was an object, then waited 7 hours on OSS-2310 (2026-12-17).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliAgent, RESULT_RESENDS } from '../adapters/agent/cli.mjs';
import { isShapeFault, parseResult } from '../adapters/agent/result.mjs';
import { open } from '../src/db.mjs';
import { askFailure } from '../src/failure.mjs';

const said = result => `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' })}\n${result ? `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: result }] } })}\n` : ''}${JSON.stringify({ type: 'result', subtype: 'success', result, session_id: 's1', total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } })}\n`;
const BAD = 'RESULT: {"status":"blocked","result":{"count":1},"suggestion":"all","evidence":["x"]}';
const GOOD = 'RESULT: {"status":"done","result":"19 drafts are ready"}';

function agent(replies) {
  const calls = [];
  const a = cliAgent({ run: async (cmd, args, opts) => { calls.push({ args, input: opts.input }); return said(replies[Math.min(calls.length - 1, replies.length - 1)]); } });
  return { a, calls };
}

test('a RESULT line of the wrong shape goes back to the same session, and the resent line is the result', async () => {
  const { a, calls } = agent([BAD, GOOD]);
  const r = await a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.equal(r.result, '19 drafts are ready');
  assert.equal(calls.length, 2, 'one resend, no fresh run');
  assert.ok(!calls[0].args.includes('--resume'));
  assert.deepEqual(calls[1].args.slice(-2), ['--resume', 's1'], 'the same session');
  assert.match(calls[1].input, /refused your RESULT line/);
  assert.match(calls[1].input, /expected string, got object/);
  assert.match(calls[1].input, /Do not redo any work/);
});

test('a shape that stays wrong fails after the resends, marked as a shape fault', async () => {
  const { a, calls } = agent([BAD]);
  await assert.rejects(a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} }), e => e.shape === true && e.kind === 'fatal' && isShapeFault(e.message));
  assert.equal(calls.length, 1 + RESULT_RESENDS);
});

test('a CLI with no resume flag fails at once on a wrong shape', async () => {
  const calls = [];
  const a = cliAgent({ cmd: 'fake', args: [], output: 'text', run: async () => { calls.push(1); return 'RESULT: {"status":"done","result":{"x":1}}'; } });
  await assert.rejects(a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} }), e => e.shape === true);
  assert.equal(calls.length, 1);
});

test('a shape fault asks on its own ticket and never waits on the same fault of another ticket', async () => {
  const db = open(':memory:');
  for (const id of ['T-1', 'T-2']) { db.upsertTicket({ id, source: 'test', title: id, job: 'build', intent: 'open' }); db.startRun({ id: `${id}#1`, ticket: id, job: 'build' }); }
  const error = 'invalid result: $.result: expected string, got object';
  const one = await askFailure(db, { ticket: 'T-1', run: 'T-1#1', sid: 'build/make', error, kind: 'fatal', class: 'owner' });
  const two = await askFailure(db, { ticket: 'T-2', run: 'T-2#1', sid: 'build/make', error, kind: 'fatal', class: 'owner' });
  assert.equal(one.asked, 1);
  assert.equal(two.asked, 1, 'its own question');
  assert.equal(two.joins, undefined);
  assert.ok(db.openQuestion('T-2'));
});

test('other faults still share one question', async () => {
  const db = open(':memory:');
  for (const id of ['T-1', 'T-2']) { db.upsertTicket({ id, source: 'test', title: id, job: 'build', intent: 'open' }); db.startRun({ id: `${id}#1`, ticket: id, job: 'build' }); }
  const error = 'spawn git ENOENT';
  await askFailure(db, { ticket: 'T-1', run: 'T-1#1', sid: 'build/make', error, kind: 'fatal', class: 'owner' });
  const two = await askFailure(db, { ticket: 'T-2', run: 'T-2#1', sid: 'build/make', error, kind: 'fatal', class: 'owner' });
  assert.deepEqual(two.joins, { ticket: 'T-1', round: 1 });
});

// OSS-4214 (run OSS-4214#1798000443641-23, step build/make) ended on "$.question: expected object, got string" after every resend.
test('a question given as one text is read as that question, with no resend and no question to the owner', async () => {
  const line = 'RESULT: {"status":"done","result":"built","question":"Which look do you want?"}';
  const { a, calls } = agent([line]);
  const r = await a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.equal(calls.length, 1, 'no resend');
  assert.deepEqual(r.question, { text: 'Which look do you want?' });
  assert.equal(parseResult('RESULT: {"status":"done","result":"ok","question":"  "}').question, undefined);
  assert.throws(() => parseResult('RESULT: {"status":"done","question":7}'), /question/);
});

// OSS-4352 (run OSS-4352#1798054266802-20, step review/review) ended on "agent gave no RESULT line" after every resend.
test('a RESULT line the agent decorated or put after words is still read', () => {
  const body = '{"status":"done","result":"ok"}';
  for (const line of [`RESULT: ${body}`, `**RESULT:** ${body}`, `\`RESULT: ${body}\``, `- RESULT: ${body}`, `> RESULT: ${body}`, `All checked. RESULT: ${body}`, `result: ${body}`]) {
    assert.equal(parseResult(`text\n${line}\n`).result, 'ok', line);
  }
  assert.throws(() => parseResult('the RESULT was fine'), /no RESULT line/);
});

// AST-3469 (run AST-3469#1798063862116-37, step build/make) ended on "agent gave no RESULT line" after every resend.
test('a final message that is the bare result object, or a RESULT line under a heading mark, is read', () => {
  const body = '{"status":"done","result":"built"}';
  assert.equal(parseResult(`Pushed.\n${body}\n`).result, 'built');
  assert.equal(parseResult(`${body}`).status, 'done');
  assert.equal(parseResult(`\`\`\`json\n${body}\n\`\`\``).result, 'built');
  assert.equal(parseResult(`## RESULT: ${body}`).result, 'built');
  assert.equal(parseResult(`### **RESULT:** ${body}`).result, 'built');
  assert.throws(() => parseResult('{"note":"no status here"}'), /no RESULT line/);
  assert.throws(() => parseResult('{"status":"maybe"}'), /no RESULT line/);
});

test('a resend after no RESULT line names the exact line to send, and the bare object ends the run without it', async () => {
  const { a, calls } = agent(['Done. Everything is pushed.', GOOD]);
  const r = await a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.equal(r.result, '19 drafts are ready');
  assert.match(calls[1].input, /no line that starts with RESULT:/);
  assert.match(calls[1].input, /RESULT: \{"status":"done","result":/);
  const bare = agent(['{"status":"done","result":"ok"}']);
  assert.equal((await bare.a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} })).result, 'ok');
  assert.equal(bare.calls.length, 1, 'no resend');
});

test('a RESULT line with plain text after it is sent back with the contract example, not read as done', async () => {
  assert.throws(() => parseResult('RESULT: I could not push the branch'), /RESULT line is not JSON/);
  const named = '{"status":"done","result":"r","lines":[{"line":1,"result":"met"}]}';
  assert.equal(parseResult(`RESULT: ${named}\nRESULT: sorry`).result, 'r');
  const { a, calls } = agent(['RESULT: I could not push the branch', GOOD]);
  const r = await a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.equal(r.result, '19 drafts are ready');
  assert.equal(calls.length, 2, 'one resend');
  assert.match(calls[1].input, /RESULT line is not JSON/);
  assert.match(calls[1].input, /RESULT: \{"status":"done","result":/);
  const stuck = agent(['RESULT: nothing to report']);
  await assert.rejects(stuck.a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} }), e => e.shape === true && /not JSON/.test(e.message));
  assert.equal(stuck.calls.length, 1 + RESULT_RESENDS);
});

// AST-3435 (run AST-3435#1798106611454-32, step build/make) ended on "agent gave no RESULT line" after every resend: the last turn of
// the session held no words, so the final text was empty while an earlier message held the line.
test('a RESULT line in an earlier message is read when the final text is empty, with no resend and no question', async () => {
  const stream = (final, ...before) => [{ type: 'system', subtype: 'init', session_id: 's1' },
    ...before.map(t => ({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } })),
    { type: 'result', subtype: 'success', result: final, session_id: 's1', total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }].map(o => JSON.stringify(o)).join('\n') + '\n';
  const calls = [];
  const a = cliAgent({ run: async () => { calls.push(1); return stream('', 'Batches are pushed.\n' + GOOD, 'Waiting on the helpers.'); } });
  const r = await a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.equal(r.result, '19 drafts are ready');
  assert.equal(calls.length, 1, 'no resend');
  const none = cliAgent({ run: async () => stream('', 'Nothing to report.') });
  // After every resend with no line anywhere, the step fails a try with the agent's last words: no shape fault, so no question to the owner.
  const go = ag => ag.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} });
  await assert.rejects(go(none), e => !e.shape && /agent failed: Nothing to report\./.test(e.message));
  await assert.rejects(go(cliAgent({ run: async () => stream('') })), e => !e.shape && /The agent ended with no words and no RESULT line\./.test(e.message));
  await assert.rejects(go(cliAgent({ run: async () => stream('Done {all pushed} but no line.') })), e => !e.shape && /agent failed: Done/.test(e.message));
});

// A session that cannot be resumed (no resume flag, or no session id) and gave no RESULT line cannot be sent back: it fails the try, never a shape fault.
test('no RESULT line from a CLI that cannot resume fails the try with its words, with no shape fault', async () => {
  const calls = [];
  const a = cliAgent({ cmd: 'fake', args: [], output: 'text', run: async () => { calls.push(1); return 'I pushed the branch and stopped.'; } });
  await assert.rejects(a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} }), e => !e.shape && /agent failed: I pushed the branch/.test(e.message));
  assert.equal(calls.length, 1);
});

// A build (step build/make) ended on "$.steps[0]: expected object, got string" after every resend.
test('a walkthrough given as plain texts is read as steps with a text, with no resend; the note check then names the missing control', async () => {
  const line = 'RESULT: {"status":"done","result":"built","prKind":"feature","steps":["Open the menu","Pick Export"]}';
  const { a, calls } = agent([line]);
  const r = await a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.equal(calls.length, 1, 'no resend');
  assert.deepEqual(r.steps, [{ text: 'Open the menu' }, { text: 'Pick Export' }]);
  assert.deepEqual(parseResult('RESULT: {"status":"done","steps":[{"target":"#a","text":"b"}]}').steps, [{ target: '#a', text: 'b' }]);
  assert.equal(parseResult('RESULT: {"status":"done","steps":"none, the menu bar"}').steps, 'none, the menu bar');
  assert.throws(() => parseResult('RESULT: {"status":"done","steps":[7]}'), /steps\[0\]/);
});

// A build gave "no RESULT line" after every resend: its answer held the result object in a form the line reader did not take.
test('a result object that sits in a fence, after words or after a RESULT with no colon is read', () => {
  const obj = '{"status":"done","result":"ok {braces} inside","leftOut":[]}';
  for (const text of [`Done.\n\`\`\`json\n${JSON.stringify(JSON.parse(obj), null, 1)}\n\`\`\``, `All good. ${obj}`, `[RESULT] ${obj}`, `RESULT = ${obj}`, `RESULT:\n${obj}`]) {
    assert.equal(parseResult(text, { build: true }).result, 'ok {braces} inside', text);
  }
  assert.throws(() => parseResult('Done, nothing to send.'), /no RESULT line/);
  assert.throws(() => parseResult('All good. {"status":"done","result":"ok"}', { build: true }), /invalid result: \$\.leftOut/);
});

// A build gave "no RESULT line" after every resend: its result object sat after words and held a raw line break inside a text.
test('a result object after words that holds a raw line break inside a text is read', () => {
  const text = 'All done.\n```json\n{"status":"done","result":"first line\nsecond line","leftOut":[]}\n```';
  assert.equal(parseResult(text, { build: true }).result, 'first line\nsecond line');
  assert.throws(() => parseResult('Done.\n{"status":"maybe","result":"a\nb"}'), /no RESULT line/);
});

// A build step gave "no RESULT line" after every resend: the RESULT line sat in an assistant message of the stream,
// followed by more messages than the engine looked back through, and the final text held none.
test('a RESULT line in an assistant message far before the last words is found', async () => {
  const lines = [{ type: 'system', subtype: 'init', session_id: 's1' },
    { type: 'assistant', message: { content: [{ type: 'text', text: GOOD }] } },
    ...Array.from({ length: 8 }, (_, i) => ({ type: 'assistant', message: { content: [{ type: 'text', text: `note ${i}` }] } })),
    { type: 'result', subtype: 'success', result: 'finished', session_id: 's1', total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }];
  const calls = [];
  const a = cliAgent({ run: async (cmd, args, opts) => { calls.push(args); return lines.map(l => JSON.stringify(l)).join('\n') + '\n'; } });
  const r = await a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.equal(r.result, '19 drafts are ready');
  assert.equal(calls.length, 1, 'no resend');
});

test('a resend answered with no words is sent back with the fault of the earlier RESULT line, not "no RESULT line"', async () => {
  const { a, calls } = agent([BAD, '', GOOD]);
  const r = await a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.equal(r.result, '19 drafts are ready');
  assert.equal(calls.length, 3);
  assert.match(calls[2].input, /expected string, got object/, 'the third call names the real fault');
  assert.doesNotMatch(calls[2].input, /held no line that starts with RESULT/);
});

test('a shape fault of an earlier answer is the failure when the resends come back with no words', async () => {
  const { a } = agent([BAD, '']);
  await assert.rejects(a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} }), e => e.shape === true && /expected string, got object/.test(e.message));
});

// A constructed replay of the stopped audit build: the answer ends with the findings object and no status, and no resend helps.
test('an answer that ends with a bare findings object and no status is a done result, with no resend', async () => {
  const bare = '```json\n{"findings":[{"key":"slow-step","title":"A slow step","problem":"It takes long.","evidence":"12 s"}]}\n```';
  const { a, calls } = agent([bare]);
  const r = await a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.equal(r.status, 'done');
  assert.equal(r.findings.length, 1);
  assert.equal(calls.length, 1, 'no resend');
});

// A build ended on "agent gave no RESULT line" because its brief told it to answer with one line when its first command was refused.
test('a one-line refusal for a tool the brief did not allow is a blocked answer that waits, not a result-shape fault', async () => {
  const { isPassingFault } = await import('../src/error-kind.mjs');
  const line = 'I lack the Bash tool: the brief was sent without an allowance for it (--allowed-tools).';
  const r = parseResult(line);
  assert.equal(r.status, 'blocked');
  assert.equal(isPassingFault(r.result), true);
  assert.throws(() => parseResult('Done. Everything is pushed.'), /no RESULT line/);
});

// A build (step build/make) ended on "agent gave no RESULT line" after 4 attempts: its final answer was one line of commentary on a
// watcher that timed out, and the RESULT line it sent sat under a long run of later messages, past the 60 the earlier-message read took.
test('a RESULT line under more than 60 later messages is read when the final answer is commentary with no line', async () => {
  const stream = (final, ...before) => [{ type: 'system', subtype: 'init', session_id: 's1' },
    ...before.map(t => ({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } })),
    { type: 'result', subtype: 'success', result: final, session_id: 's1', total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }].map(o => JSON.stringify(o)).join('\n') + '\n';
  const notes = Array.from({ length: 80 }, (_, i) => `Read partial ${i}.`);
  const commentary = 'The last stale watcher hit its time limit. It changes nothing: I had already read all partials and sent the RESULT line above.';
  const calls = [];
  const a = cliAgent({ run: async () => { calls.push(1); return stream(commentary, GOOD, ...notes, commentary); } });
  const r = await a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.equal(r.result, '19 drafts are ready');
  assert.equal(calls.length, 1, 'no resend');
});

// The design brief step stopped a ticket: the step's index file shows a RESULT line with a `design` part and no `leftOut`, yet the line was refused for it after every resend.
test('a design step result with its design part and no leftOut is read as done', () => {
  const line = 'RESULT: {"status":"done","result":"brief","design":{"brief":{"rules":["AGENTS.md"],"approved":["a"],"platform":"web"},"board":[{"source":"a","note":"b"}]}}';
  assert.equal(parseResult(line, { build: true }).design.brief.platform, 'web');
  assert.throws(() => parseResult('RESULT: {"status":"done","result":"ok"}', { build: true }), /invalid result: \$\.leftOut/);
});

// A build (OSS-7687, step build/make) ended on "agent gave no RESULT line" after every resend: its answer to a refused probe
// used none of the brief's words or the earlier fixes' words. Each wording below is a blocked answer that waits, never a send-back.
test('a refused probe told in any wording is a blocked answer that waits, with no resend and no owner question', async () => {
  const { isPassingFault } = await import('../src/error-kind.mjs');
  const said = [
    'The probe `true` was denied. Bash is not available to me, so I stop here.',
    'Stopping: I have no access to Bash in this run.\nThe brief was sent without the permission it needs.',
    'My tool list has no Bash, and the probe command was declined. No other work was done.',
  ];
  for (const text of said) {
    const r = parseResult(text);
    assert.equal(r.status, 'blocked', text);
    assert.equal(isPassingFault(r.result), true, text);
    const { a, calls } = agent([text]);
    await assert.rejects(a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} }), e => /waits and runs again/.test(e.message) && !e.shape);
    assert.equal(calls.length, 1, 'no resend');
  }
  assert.throws(() => parseResult('I ran the tests and then the session ended.\nBash output was long.'), /no RESULT line/);
});

// A build (OSS-9439, step build/make) ended on "agent gave no RESULT line" after every resend: its one-line answer to a refused probe
// named the command or the shell, and said it was blocked, rejected or could not run. Each wording is a blocked answer that waits.
test('a refused probe told as a blocked, rejected or unrunnable command is a blocked answer that waits, with no resend', async () => {
  const { isPassingFault } = await import('../src/error-kind.mjs');
  const said = [
    'The probe command was blocked, so I stopped and did no other work.',
    'The shell rejected `true`. I have no way to run commands, so I stop here.',
    'I cannot run any command in this session: the tool call was disallowed.',
    'The harness forbids the shell tool here, so I did nothing.',
  ];
  for (const text of said) {
    const r = parseResult(text);
    assert.equal(r.status, 'blocked', text);
    assert.equal(isPassingFault(r.result), true, text);
    const { a, calls } = agent([text]);
    await assert.rejects(a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} }), e => /waits and runs again/.test(e.message) && !e.shape);
    assert.equal(calls.length, 1, 'no resend');
  }
  assert.throws(() => parseResult('I ran the tests and then the session ended.\nThe command output was long and the shell stayed open.'), /no RESULT line/);
});

// A build (step build/make) ended on "agent gave no RESULT line" after every resend: its answer to a refused probe said the tool was missing,
// off, not granted or not run. Each wording is a blocked answer that waits, never a send-back.
test('a refused probe told as a missing, disabled or ungranted tool is a blocked answer that waits, with no resend', async () => {
  const { isPassingFault } = await import('../src/error-kind.mjs');
  const said = [
    'The Bash tool is missing, so I stopped.',
    'The probe command was not run: tool use is off for this session.',
    'I do not have a shell, so the probe cannot execute.',
    'Stopping: the permission prompt for the probe was declined.',
    'Bash was not granted to this session.',
  ];
  for (const text of said) {
    const r = parseResult(text);
    assert.equal(r.status, 'blocked', text);
    assert.equal(isPassingFault(r.result), true, text);
    const { a, calls } = agent([text]);
    await assert.rejects(a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} }), e => /waits and runs again/.test(e.message) && !e.shape);
    assert.equal(calls.length, 1, 'no resend');
  }
  assert.throws(() => parseResult('I ran the tests and then the session ended.\nThe shell stayed open and the output was long.'), /no RESULT line/);
});

// A design step (draw) ended on "agent gave no RESULT line" after every resend: its answer was its question in words.
test('a short answer that ends on a question with no RESULT line is a blocked answer, with no resend', async () => {
  const text = 'I read the questions and the mock.\nWhich look do you want for the card?';
  assert.deepEqual(parseResult(text), { status: 'blocked', result: 'Which look do you want for the card?' });
  assert.throws(() => parseResult('Done. Is it pushed? Yes.'), /no RESULT line/);
  const { a, calls } = agent([text]);
  await assert.rejects(a.run({ step: { id: 'draw' }, ticket: { id: 'T-1', title: 't' }, outputs: {} }), e => !e.shape && /agent blocked/.test(e.message));
  assert.equal(calls.length, 1, 'no resend');
});

test('a leftOut line below 1 goes back with the rule that items count from 1', async () => {
  const bad = 'RESULT: {"status":"done","result":"x","leftOut":[{"part":"p","state":"own","line":0}]}';
  const { a, calls } = agent([bad, 'RESULT: {"status":"done","result":"x","leftOut":[{"part":"p","state":"own","line":1}]}']);
  const r = await a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} });
  assert.equal(calls.length, 2);
  assert.match(calls[1].input, /below 1/);
  assert.match(calls[1].input, /counts from 1, never from 0/);
  assert.equal(r.leftOut[0].line, 1);
});

test('a build that answers in prose after every resend fails its try with its words, with no shape fault', async () => {
  const { a, calls } = agent(['I changed nothing: this machine lacks the live board.']);
  await assert.rejects(a.run({ step: { id: 'make' }, ticket: { id: 'T-1', title: 't' }, outputs: {} }), e => e.shape !== true && e.failed?.reason === 'I changed nothing: this machine lacks the live board.' && !e.blocked);
  assert.equal(calls.length, 1 + RESULT_RESENDS);
});

test('a dropped finding named by its title is read with that title as its key', () => {
  const line = 'RESULT: {"status":"done","result":"audit done","dropped":[{"title":"slow-page","reason":"measured fine"},{"title":"odd-color"},"old-card"]}';
  const r = parseResult(line);
  assert.deepEqual(r.dropped.map(d => d.key), ['slow-page', 'odd-color', 'old-card']);
  assert.equal(r.dropped[0].reason, 'measured fine');
  assert.equal(r.dropped[1].reason, '', 'a missing reason is left for the audit check to name');
});
