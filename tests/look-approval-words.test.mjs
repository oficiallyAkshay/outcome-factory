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
import { answer, ask, takeNote, approvedLook } from '../src/questions.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { local } from '../adapters/tracker/local.mjs';

const RUNBOOK = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'template', 'runbooks', 'design.json'), 'utf8'));
const BRIEF = { design: { brief: { rules: ['rules.md'], approved: ['the last look'], platform: 'web' }, board: [{ source: 'https://example.com/ref', note: 'quiet' }],
  area: { product: [{ id: 'board', name: 'Board' }], changes: [], affects: [], requirements: ['The board stays calm'] } } };
const ok = x => ({ status: 'done', result: 'ok', ...x });
const look = () => Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which look do you pick?', suggestion: 'Build look A', evidence: ['review passed'], choices: [
  { label: 'Build look A', description: 'A calm board with few lines.', image: 'a.png' }, { label: 'Build look B', description: 'A dense board with bold bands.', image: 'b.png' }] } });

// reading: what the one-turn model call replies (null: it fails). ask: the turns of the asking agent after the first question.
function setup({ reading = 'CHANGE', then = [], first = look() } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look for the board', job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  const dir = mkdtempSync(join(tmpdir(), 'look-'));
  let drawn = 0;
  const draw = () => { drawn++; writeFileSync(join(dir, 'a.png'), `first ${drawn}`); writeFileSync(join(dir, 'b.png'), `second ${drawn}`); return ok({ design: { direction: 'quiet', pictures: ['a.png', 'b.png'] } }); };
  const asks = [first, ...then], heard = {}, read = [];
  let asked = 0;
  const agent = { dir: async () => dir, run: async ({ step, instructions }) => {
    (heard[step.id] ??= []).push(instructions.join('\n'));
    if (step.id === 'brief') return ok(BRIEF);
    if (step.id === 'draw') return draw();
    if (step.id === 'review' || step.id === 'final') return ok({ design: { pass: true, checked: [{ requirement: 1, result: 'met' }], reviewed: ['a.png', 'b.png'] } });
    if (step.id === 'build') return ok(); // nothing left off main, so no check and no landing follows
    const t = asks[Math.min(asked++, asks.length - 1)];
    if (t instanceof Error) throw t;
    return t;
  }, complete: async prompt => { read.push(prompt); if (reading === null) throw new Error('down'); return reading; } };
  const setReading = v => { reading = v; };
  const adapters = { agent, tracker: local({ db }) };
  const once = () => runJob(db, { run: 'D#1', runbook: RUNBOOK, ticket: db.ticket('D'), adapters, code: { ...builtins(adapters).code, 'github.unlanded': () => false, 'tracker.comment': () => null }, waits: { 'github.pr.merged': async () => true, 'github.deploy.done': async () => true } });
  const go = async () => { let r; for (let i = 0; i < 12; i++) { r = await once(); if (db.openQuestion('D') || r.state !== 'waiting' || db.waitingStep('D#1')?.output?.unapproved) break; } return r; };
  return { db, go, heard, read, agent, dir, reading: setReading };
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

test('a change he asked for goes to the draw step at once: the ask step, which can draw nothing, is not started on it', async () => {
  const w = setup({ then: [look()] });
  const r = await reply(w, { text: 'these pages are made up, show me the real screens' });
  assert.equal(r.state, 'waiting');
  assert.equal(w.heard.draw.length, 2);
  assert.match(w.heard.draw[1], /main instruction: these pages are made up/);
  assert.equal(w.heard.ask.length, 2, 'one ask for each drawing');
  assert.equal(w.db.openQuestion('D').round, 2);
});

test('an unreadable reply approves nothing, and a second end with no new look fails the step instead of done', async () => {
  const w = setup({ reading: 'maybe', then: [ok()] });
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
  assert.match(w.db.waitingStep('D#1').output.error, /Nothing is approved.*waits for the owner to write on this ticket in the app/);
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

// The whole shipped design job with its real gates: pick, build, match, land. The build adds a screenshot the owner has not seen.
function whole({ ask: turn = 'ask', during = null } = {}) {
  let reading = 'GO';
  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', title: 'The board shows its numbers in a look you approve', body: 'Show me 2 looks to pick from, then build the pick.', job: 'design', intent: 'open', roles: ['owner-review'] });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  const dir = mkdtempSync(join(tmpdir(), 'look-'));
  for (const f of ['a.png', 'b.png', 'built.png']) writeFileSync(join(dir, f), f);
  const ran = [];
  const agent = { dir: async () => dir, complete: async () => reading, run: async ({ step }) => {
    ran.push(step.id);
    if (step.id === 'brief') return ok(BRIEF);
    if (step.id === 'draw') return ok({ design: { direction: 'quiet', pictures: ['a.png', 'b.png'] } });
    if (step.id === 'review' || step.id === 'final' || step.id === 'match') return ok({ design: { pass: true, checked: [{ requirement: 1, result: 'met' }], reviewed: ['a.png', 'b.png'] } });
    if (step.id === 'ask' && turn === 'ask' && ran.filter(s => s === 'ask').length === 1) throw look();
    if (step.id === 'build') { await during?.(db); return ok({ attachments: ['built.png'] }); }
    return ok();
  } };
  const adapters = { agent, tracker: local({ db }) };
  const code = { ...builtins(adapters).code, 'github.unlanded': () => true, 'tracker.comment': () => null };
  const go = async () => { let r; for (let i = 0; i < 12; i++) { r = await runJob(db, { run: 'D#1', runbook: RUNBOOK, ticket: db.ticket('D'), adapters, code, waits: { 'github.pr.merged': async () => true, 'github.deploy.done': async () => true } }); if (db.openQuestion('D') || r.state !== 'waiting' || db.waitingStep('D#1')?.output?.unapproved && !db.entries('D').some(e => e.key === 'n:D:w1')) break; } return r; };
  return { db, go, ran, reading: v => { reading = v; } };
}
const picked = async w => { await w.go(); answer(w.db, 'D', { round: 1, choice: 'Build look A' }); return w.go(); };

test('one approval is enough: pick, build, a passed match, then land with no second question', async () => {
  const w = whole();
  assert.equal((await picked(w)).state, 'done');
  assert.equal(w.db.entries('D', 'question').length, 1);
  assert.deepEqual(w.ran, ['brief', 'draw', 'review', 'final', 'ask', 'ask', 'build', 'match', 'land']);
});

test('with no pick at the ask step, the look before the landing still asks', async () => {
  const w = whole({ ask: 'skip' });
  await w.go();
  assert.match(w.db.openQuestion('D').body.text, /Merge it\?/);
  assert.ok(!w.ran.includes('land'));
});

test('what the owner asks for after the pick, never shown again, is asked at the look', async () => {
  const w = whole({ during: db => { w.reading('CHANGE'); return takeNote(db, 'D', { id: 'w1', text: 'make the header blue' }); } });
  await picked(w);
  assert.match(w.db.openQuestion('D').body.text, /Merge it\?/);
  assert.ok(!w.ran.includes('land'));
});

test('a change asked at the ask step is drawn, reviewed, sealed and asked again before build starts', async () => {
  const w = setup({ then: [ok(), look(), ok()] });
  await reply(w, { choice: 'Build look A', text: 'use the real header' });
  assert.equal(w.db.openQuestion('D').round, 2);
  assert.equal(w.heard.draw.length, 2);
  assert.equal(w.heard.review.length, 2);
  assert.equal(w.heard.build, undefined);
  w.reading('GO');
  answer(w.db, 'D', { round: 2, choice: 'Build look A' });
  await w.go();
  assert.equal(w.heard.build.length, 1);
});

for (const choice of ['No, keep the current look', 'Keep the current look']) test(`"${choice}" is a decision: the ticket ends with that result and builds and merges nothing`, async () => {
  const q = look().question;
  const first = Object.assign(look(), { question: { ...q, choices: [...q.choices, { label: choice, description: 'Nothing changes on the page.' }] } });
  const w = setup({ first, then: [ok()] });
  const r = await reply(w, { choice });
  assert.equal(w.heard.build, undefined);
  assert.equal(w.heard.land, undefined);
  assert.equal(w.db.entries('D', 'question').length, 1);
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

test('an outage of the reading call is retried: no change is asked for and nothing is approved', async () => {
  const w = setup({ reading: null, then: [ok()] });
  const r = await reply(w, { choice: 'Build look A', text: 'love it' });
  assert.equal(r.kind, 'transient', JSON.stringify(r));
  assert.equal(w.heard.draw.length, 1, 'nothing is drawn again');
  assert.equal(w.heard.build, undefined);
  assert.equal(w.db.openQuestion('D'), null);
  w.reading('GO');
  assert.equal((await w.go()).state, 'done');
  assert.equal(w.heard.build.length, 1);
});

for (const choice of ['No border', 'Don\'t round the corners', 'Leave the header plain']) test(`"${choice}" with a picture of its own is a pick, not a refusal`, async () => {
  const q = look().question;
  const first = Object.assign(look(), { question: { ...q, choices: [{ label: choice, description: 'A calm board with few lines.', image: 'a.png' }, q.choices[1]] } });
  const w = setup({ first, then: [ok()] });
  assert.equal((await reply(w, { choice })).state, 'done');
  assert.equal(w.heard.build.length, 1);
  assert.equal(approvedLook(w.db, 'D')?.picked, choice);
});

test('after a skip the wait says to write in the app, and shows as waiting for the owner', async () => {
  const w = setup({ reading: 'NONE', then: [ok()] });
  await reply(w, { text: 'Skip' });
  assert.match(w.db.waitingStep('D#1').output.error, /in the app.*tracker comment does not/);
  w.db.moveRun('D#1', ['running'], 'waiting');
  const why = explainer(w.db, layoutOf([{ id: 'all', catchAll: true, slots: 1 }], 1, [])).explain({ ...w.db.ticket('D'), stage: 'waiting' });
  assert.match(why.text, /waits for your words/i);
});

for (const [name, say] of [
  ['free words with no label', async w => { await w.go(); answer(w.db, 'D', { round: 1, text: 'the first one, looks great' }); }],
  ['a skip and then the owner\'s approval in the app', async w => {
    w.reading('NONE'); await w.go(); answer(w.db, 'D', { round: 1, text: 'Skip' }); await w.go();
    await takeNote(w.db, 'D', { id: 'w1', text: 'approve look A, build it' }); w.reading('GO');
  }],
]) test(`${name}, read as approval, is not asked again at the merge`, async () => {
  const w = whole();
  await say(w);
  assert.equal((await w.go()).state, 'done');
  assert.equal(w.db.entries('D', 'question').length, 1);
  assert.ok(w.ran.includes('land'));
});

test('a brand question that shows nothing is not a look: its answer asks for no new pictures', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'N', source: 's', title: 'Name the product', job: 'build', intent: 'open' });
  db.startRun({ id: 'N#1', ticket: 'N', job: 'build' });
  let turn = 0;
  const agent = { complete: async () => 'CHANGE', run: async () => {
    if (turn++) return ok();
    throw Object.assign(new Error('blocked'), { blocked: true, question: { class: 'brand', text: 'What is the new product name?', suggestion: 'Pick later', evidence: ['e'],
      choices: [{ label: 'Keep it open', description: 'No name yet.' }, { label: 'Pick later', description: 'The name waits.' }] } });
  } };
  const once = () => runJob(db, { run: 'N#1', runbook: { id: 'build', steps: [{ id: 'build', kind: 'agent', index: 'b.md' }] }, ticket: db.ticket('N'), adapters: { agent, tracker: local({ db }) }, code: {}, waits: {} });
  await once();
  assert.equal(db.entries('N', 'question')[0].body.class, 'brand');
  answer(db, 'N', { round: 1, text: 'Call it Harbor' });
  assert.equal((await once()).state, 'done');
});

// Live, 2026-12-29: the question showed crops, which the engine lets through, and the owner's yes was refused as no yes.
test('a yes to a question that shows crops of the reviewed pictures approves the look', async () => {
  const first = look();
  const w = setup({ first, then: [ok()] });
  for (const c of first.question.choices) c.image = c.image.replace('.png', '-crop.png');
  const run = w.agent.run;
  w.agent.run = async x => { if (x.step.id === 'ask') for (const n of ['a', 'b']) writeFileSync(join(w.dir, `${n}-crop.png`), `the part of ${n}`); return run(x); };
  await reply(w, { choice: 'Build look A', text: '' });
  assert.equal(w.db.keyed('look-unasked:D#1').length, 0, 'his yes is not refused');
  assert.ok(w.heard.build, 'the picked look is built');
});
