// An answer about a look is approval only when it says so: words beside a pick are read first, and a skip approves nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { answer, ask, takeNote } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';

const RUNBOOK = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'template', 'runbooks', 'design.json'), 'utf8'));
const BRIEF = { design: { brief: { rules: ['rules.md'], approved: ['the last look'], platform: 'web' }, board: [{ source: 'https://example.com/ref', note: 'quiet' }] } };
const ok = x => ({ status: 'done', result: 'ok', ...x });
const look = () => Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which look do you pick?', suggestion: 'Build look A', evidence: ['review passed'], choices: [
  { label: 'Build look A', description: 'A calm board with few lines.', image: 'a.png' }, { label: 'Build look B', description: 'A dense board with bold bands.', image: 'b.png' }] } });

// reading: what the one-turn model call replies (null: it fails). ask: the turns of the asking agent after the first question.
function setup({ reading = 'CHANGE', then = [] } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look for the board', job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  const dir = mkdtempSync(join(tmpdir(), 'look-'));
  let drawn = 0;
  const draw = () => { drawn++; writeFileSync(join(dir, 'a.png'), `first ${drawn}`); writeFileSync(join(dir, 'b.png'), `second ${drawn}`); return ok({ design: { direction: 'quiet', pictures: ['a.png', 'b.png'] } }); };
  const asks = [look(), ...then], heard = {}, read = [];
  let asked = 0;
  const agent = { dir: async () => dir, run: async ({ step, instructions }) => {
    (heard[step.id] ??= []).push(instructions.join('\n'));
    if (step.id === 'brief') return ok(BRIEF);
    if (step.id === 'draw') return draw();
    if (step.id === 'review') return ok({ design: { pass: true, reviewed: ['a.png', 'b.png'] } });
    const t = asks[Math.min(asked++, asks.length - 1)];
    if (t instanceof Error) throw t;
    return t;
  }, complete: async prompt => { read.push(prompt); if (reading === null) throw new Error('down'); return reading; } };
  const setReading = v => { reading = v; };
  const adapters = { agent, tracker: local({ db }) };
  const once = () => runJob(db, { run: 'D#1', runbook: RUNBOOK, ticket: db.ticket('D'), adapters, code: builtins(adapters).code, waits: { 'github.pr.merged': async () => true } });
  const go = async () => { let r; for (let i = 0; i < 12; i++) { r = await once(); if (db.openQuestion('D') || r.state !== 'waiting' || db.waitingStep('D#1')?.output?.unapproved) break; } return r; };
  return { db, go, heard, read, reading: setReading };
}
const reply = async (w, a) => { await w.go(); answer(w.db, 'D', { round: 1, ...a }); return w.go(); };

for (const [name, a] of [
  ['a pick with words that ask for the real page', { choice: 'Build look A', text: 'Show this in the context of the real live website, not in isolation: it does not follow the existing site at all' }],
  ['a yes with words that say no', { choice: 'Build look A', text: 'hmm no. prioritise the impact numbers and use the real website\'s look' }],
]) test(`${name} is a change request: drawn again and shown again, never done`, async () => {
  const w = setup({ then: [ok(), look()] });
  const r = await reply(w, a);
  assert.equal(r.state, 'waiting');
  assert.equal(w.db.openQuestion('D').round, 2, 'the new look is shown to the owner');
  assert.ok(w.heard.draw.at(-1).includes(`This is your main instruction: ${a.text}`));
  assert.match(w.heard.draw.at(-1), /Context only, not approval: the owner picked "Build look A"/);
});

test('a reading that fails approves nothing, and a second end with no new look fails the step instead of done', async () => {
  const w = setup({ reading: null, then: [ok()] });
  const r = await reply(w, { choice: 'Build look A', text: 'looks good, go' });
  assert.equal(r.step, 'design/ask', JSON.stringify(r));
  assert.notEqual(w.db.ticket('D').stage, 'done');
});

test('a plain pick ends done and reads no words', async () => {
  const w = setup({ then: [ok()] });
  assert.equal((await reply(w, { choice: 'Build look A' })).state, 'done');
  assert.equal(w.read.length, 0);
});

test('a pick with words that only agree stays approval', async () => {
  const w = setup({ reading: 'GO', then: [ok()] });
  assert.equal((await reply(w, { choice: 'Build look A', text: 'looks good, go' })).state, 'done');
});

test('a skip approves nothing: the ticket stays open, says what it waits for, and asks nothing again', async () => {
  const w = setup({ reading: 'NONE', then: [ok()] });
  const r = await reply(w, { text: 'Skip' });
  assert.equal(r.state, 'waiting');
  assert.equal(w.db.openQuestion('D'), null);
  assert.match(w.db.waitingStep('D#1').output.error, /Nothing is approved.*waits for the owner to write on the ticket/);
  await w.go();
  assert.equal(w.db.entries('D', 'question').length, 1);
  assert.notEqual(w.db.ticket('D').stage, 'done');
});

test('after a skip, the owner\'s own words on the ticket move it on; a tracker comment does not', async () => {
  const w = setup({ reading: 'NONE', then: [ok()] });
  await reply(w, { text: 'Skip' });
  w.db.addEntry({ ticket: 'D', kind: 'note', key: 'n:D:comment', body: { text: 'looks good', read: null } });
  assert.equal((await w.go()).state, 'waiting');
  await takeNote(w.db, 'D', { id: 'w1', text: 'build look A as shown' });
  w.reading('GO');
  assert.equal((await w.go()).state, 'done');
});

test('"Merge it" with words that ask for a change merges nothing', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'P', source: 's', title: 'Page', job: 'build', intent: 'open', roles: ['owner-review'] });
  db.startRun({ id: 'r', ticket: 'P', job: 'build' });
  ask(db, 'P', { need: { kind: 'ticket' }, text: 'This change is for your look. Merge it?', choices: ['Merge it', 'Do not merge'], suggestion: 'Merge it', evidence: ['e'], approval: 'merge:P:look1' });
  answer(db, 'P', { round: 1, choice: 'Merge it', text: 'but make the header blue first' });
  const { code } = builtins({ agent: { complete: async () => 'CHANGE' } });
  await assert.rejects(() => code['github.look']({ db, run: 'r', ticket: db.ticket('P'), outputs: {} }), e => /make the header blue first/.test(e.sendBack));
});
