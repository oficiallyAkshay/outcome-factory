// A job that goes on in its own session gets only the handover (adapters/agent/resume.mjs): each new instruction and a changed ticket
// are in it whole, the answer of the owner first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { answerInstruction } from '../src/questions.mjs';
import { instructionText, handoverText } from '../adapters/agent/resume.mjs';

const sample = readFileSync(new URL('./fixtures/claude-stream.jsonl', import.meta.url), 'utf8');
const init = id => `${JSON.stringify({ type: 'system', subtype: 'init', session_id: id, model: 'm' })}\n`;

function rig() {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  for (const r of ['r1', 'r2']) db.startRun({ id: r, ticket: 'T-1', job: 'build' });
  const calls = [], plan = ['S-1'];
  const run = async (cmd, args, o) => {
    calls.push({ args, input: o.input });
    const step = plan.shift() ?? 'answer';
    o.onStdout?.(init(step === 'answer' ? 'S-new' : step));
    if (step === 'answer') return sample;
    throw Object.assign(new Error('claude was killed'), { code: null });
  };
  const agent = cliAgent({ run }, { scratch: mkdtempSync(join(tmpdir(), 'of-sess-')) });
  const go = (runId, ticket, instructions = []) => agent.run({ db, run: runId, step: { id: 'build' }, index: 'i.md', ticket, outputs: {}, instructions });
  const saved = () => db.addEntry({ ticket: 'T-1', kind: 'saved', key: 'saved:r1:1', body: { run: 'r1', cause: 'withdrawn:order', head: null, files: [], leftOut: [], kept: null, commits: [], machine: hostname(), minutes: 2, tokens: 5, whole: true } });
  return { db, calls, go, saved };
}

test('an answer to a question of 900 characters reaches a session resumed by its id, choice and words whole', async () => {
  const r = rig();
  await assert.rejects(r.go('r1', { id: 'T-1', title: 'Do it' }), /killed/);
  r.saved();
  const question = 'Q'.repeat(900);
  const words = 'Collect no more. Stop at the helpers that run now and report what you have.';
  await r.go('r2', { id: 'T-1', title: 'Do it' }, [answerInstruction(question, 'Stop collecting', words)]);
  const c = r.calls.at(-1);
  assert.equal(c.args[c.args.indexOf('--resume') + 1], 'S-1');
  assert.ok(c.input.includes('Stop collecting'));
  assert.ok(c.input.includes(words));
  assert.ok(c.input.indexOf(words) < c.input.indexOf(question), 'the answer comes before the question');
});

test('a ticket whose text changed between a stop and a resume gives its new title and text whole', async () => {
  const r = rig();
  await assert.rejects(r.go('r1', { id: 'T-1', title: 'Do it' }), /killed/);
  r.saved();
  const body = 'New text line.\n'.repeat(400);
  await r.go('r2', { id: 'T-1', title: 'Do the new thing', body, updated: Date.now() + 60_000 });
  const c = r.calls.at(-1);
  assert.ok(c.input.includes('Do the new thing'));
  assert.ok(c.input.includes(body));
});

test('a step cut inside its run with no save gives the changed ticket text the same way', async () => {
  const r = rig();
  await assert.rejects(r.go('r1', { id: 'T-1', title: 'Do it' }), /killed/);
  await r.go('r1', { id: 'T-1', title: 'Newer title', body: 'Newer body', updated: Date.now() + 60_000 });
  const c = r.calls.at(-1);
  assert.ok(c.input.includes('Newer title') && c.input.includes('Newer body'));
});

test('a long instruction keeps its end and names what was left out; owner answers come first, newest first', () => {
  const long = `${'a'.repeat(5000)}THE END`;
  const t = instructionText(long);
  assert.ok(t.endsWith('THE END') && /first 1007 characters are left out/.test(t));
  const q = 'Q'.repeat(5000), a = 'my answer';
  const cut = instructionText(answerInstruction(q, 'Yes', a));
  assert.ok(cut.startsWith('The owner answered: Yes: my answer') && /characters of the question left out/.test(cut) && cut.length < 4200);
  const text = handoverText({ saved: { at: 1 }, changed: { instructions: [answerInstruction('q1', 'A', 'first-words'), 'plain', answerInstruction('q2', 'B', 'second-words')] } });
  assert.ok(text.indexOf('second-words') < text.indexOf('first-words') && text.indexOf('first-words') < text.indexOf('instruction: plain'));
});
