// One function answers whether the owner said yes to a look of a design run; no other job reads a side answer that way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { answer, takeNote } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';

const shipped = f => JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'template', 'runbooks', f), 'utf8'));
const DESIGN = shipped('design.json'), BUILD = shipped('build.json');
const ok = x => ({ status: 'done', result: 'ok', ...x });
const BRIEF = { design: { brief: { rules: ['rules.md'], approved: ['the last look'], platform: 'web' }, board: [{ source: 'https://example.com/ref', note: 'quiet' }] } };
const look = (more = [], undoable = false) => Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which look do you pick?', suggestion: 'Build look A', evidence: ['review passed'], choices: [
  { label: 'Build look A', description: 'A calm board with few lines.', image: 'a.png', ...(undoable && { undoable }) }, { label: 'Build look B', description: 'A dense board with bold bands.', image: 'b.png' }, ...more] } });
// The stub reader: a change when the words ask for blue, nothing for a skip, else agreement.
const read = async p => { const w = p.split('Written by the owner:')[1].split('\n')[0]; return /blue/i.test(w) ? 'CHANGE' : /\bskip\b/i.test(w) ? 'NONE' : 'GO'; };

function world({ roles = [], pick = true, during = null, note = null, quote = null, reader = read, more = [], undoable = false } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', title: 'The board shows its numbers in a look you approve', body: 'Show me 2 looks to pick from, then build the pick.', job: 'design', intent: 'open', roles });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  const dir = mkdtempSync(join(tmpdir(), 'yes-'));
  writeFileSync(join(dir, 'built.png'), 'built');
  const ran = [];
  let asked = false, drawn = 0;
  const agent = { dir: async () => dir, complete: reader, run: async ({ step, run }) => {
    ran.push(step.id);
    if (step.id === 'brief') return ok(BRIEF);
    if (step.id === 'draw') { drawn++; for (const f of ['a.png', 'b.png']) writeFileSync(join(dir, f), `${f} ${run} ${drawn}`); return ok({ design: { direction: 'quiet', pictures: ['a.png', 'b.png'] } }); }
    if (step.id === 'review' || step.id === 'match') return ok({ design: { pass: true, reviewed: ['a.png', 'b.png'] } });
    if (step.id === 'ask') {
      if (pick && !asked) { asked = true; throw look(more, undoable); }
      return ok(quote ? { design: { pick: quote } } : {});
    }
    if (step.id === 'build') { await during?.(db); return ok({ attachments: ['built.png'] }); }
    return ok();
  } };
  if (note) db.addEntry({ ticket: 'D', kind: 'instruction', key: 'n:D:0', body: { note } });
  const adapters = { agent, tracker: local({ db }) };
  const code = { ...builtins(adapters).code, 'github.unlanded': () => true, 'tracker.comment': () => null };
  const go = async (run = 'D#1') => { let r; for (let i = 0; i < 14; i++) { r = await runJob(db, { run, runbook: DESIGN, ticket: db.ticket('D'), adapters, code, waits: { 'github.pr.merged': async () => true, 'github.deploy.done': async () => true } }); if (db.openQuestion('D') || r.state !== 'waiting' || db.waitingStep(run)?.output?.unapproved) break; } return r; };
  return { db, go, ran };
}
const say = (db, text, id = 'w1') => takeNote(db, 'D', { id, text });
const picked = async w => { await w.go(); answer(w.db, 'D', { round: 1, choice: 'Build look A' }); };
const merges = db => db.entries('D', 'question').filter(q => /Merge it\?/.test(q.body.text)).length;

for (const roles of [[], ['owner-review']]) {
  const name = roles.join() || 'no role';
  test(`a change written between the pick and the end of ask is never built or merged unshown (${name})`, async () => {
    const w = world({ roles });
    await picked(w); await say(w.db, 'make the header blue');
    await w.go();
    assert.ok(!w.ran.includes('build') && !w.ran.includes('land'), w.ran.join());
    assert.equal(w.ran.filter(s => s === 'draw').length, 2);
  });
  test(`a change noted during the build asks at the merge (${name})`, async () => {
    const w = world({ roles, during: db => say(db, 'make the header blue') });
    await picked(w); await w.go();
    assert.equal(merges(w.db), 1);
    assert.ok(!w.ran.includes('land'));
  });
  test(`thanks during the build keeps the one approval (${name})`, async () => {
    const w = world({ roles, during: db => say(db, 'thanks, looks great') });
    await picked(w);
    assert.equal((await w.go()).state, 'done');
    assert.equal(w.db.entries('D', 'question').length, 1);
    assert.ok(w.ran.includes('land'));
  });
}

for (const label of ['Neither', 'Draw new ones', 'Decide later', 'Show me more options']) test(`the choice "${label}" names no look, so nothing is built`, async () => {
  const w = world({ more: [{ label, description: 'None of these two looks.' }] });
  await w.go(); answer(w.db, 'D', { round: 1, choice: label });
  await w.go();
  assert.ok(!w.ran.includes('build') && !w.ran.includes('land'), w.ran.join());
});

for (const [text, more] of [['Skip', []], [null, [{ label: 'No, keep the current page', description: 'Nothing changes on the page.' }]]]) test(`thanks after "${text ?? more[0].label}" is no yes, and naming a look is`, async () => {
  const w = world({ more });
  await w.go(); answer(w.db, 'D', { round: 1, ...(text ? { text } : { choice: more[0].label }) });
  await say(w.db, 'thanks, what is the status?');
  await w.go();
  assert.ok(!w.ran.includes('build') && !w.ran.includes('land'), w.ran.join());
  await say(w.db, 'approve look A, build it', 'w2');
  await w.go();
  assert.ok(w.ran.includes('land'), w.ran.join());
});

test('a look the engine picked for the owner is no yes: the merge is asked', async () => {
  const w = world({ undoable: true });
  await w.go();
  assert.equal(merges(w.db), 1);
  assert.ok(!w.ran.includes('land'));
});

test('words the agent quotes are no yes once the owner asked for a change after them', async () => {
  const w = world({ pick: false, note: 'approved, build it', quote: 'approved, build it' });
  await say(w.db, 'Wait, make the header blue instead');
  await w.go();
  assert.ok(!w.ran.includes('land'), w.ran.join());
});

test('a second run does not land new pictures on the first run\'s approval', async () => {
  const w = world();
  await picked(w);
  assert.equal((await w.go()).state, 'done');
  w.db.moveRun('D#1', ['running', 'waiting'], 'done');
  w.db.startRun({ id: 'D#2', ticket: 'D', job: 'design' });
  w.ran.length = 0;
  await w.go('D#2');
  assert.equal(merges(w.db), 1);
  assert.ok(!w.ran.includes('land'), w.ran.join());
});

test('"Merge it" with a change, read unreadably and then as go, asks again for the redone page', async () => {
  let n = 0;
  const w = world({ pick: false, reader: async () => (n++ ? 'GO' : 'maybe') });
  await w.go();
  answer(w.db, 'D', { round: 1, choice: 'Merge it', text: 'make it blue first' });
  await w.go();
  assert.equal(merges(w.db), 2);
  assert.ok(!w.ran.includes('land'), w.ran.join());
});

test('a note written after a plain "Merge it" stops the merge', async () => {
  const w = world({ pick: false });
  await w.go();
  answer(w.db, 'D', { round: 1, choice: 'Merge it' });
  await say(w.db, 'make the header blue');
  await w.go();
  assert.ok(!w.ran.includes('land'), w.ran.join());
});

for (const [choice, text] of [['No, keep the list as it is'], [null, 'Skip'], [null, 'Yes but only on wide screens']]) test(`a build's side question answered "${choice ?? text}" skips, holds and fails nothing`, async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', title: 'Count the items', job: 'build', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'build' });
  const dir = mkdtempSync(join(tmpdir(), 'yes-'));
  for (const f of ['a.png', 'b.png']) writeFileSync(join(dir, f), f);
  const ran = [];
  let asked = false;
  const agent = { dir: async () => dir, complete: async () => (choice ? 'NONE' : /skip/i.test(text) ? 'NONE' : 'CHANGE'), run: async ({ step }) => {
    ran.push(step.id);
    if (!asked) { asked = true; throw Object.assign(new Error('blocked'), { blocked: true, question: { class: 'brand', text: 'Should the count also show in the side list?', suggestion: 'No, keep the list as it is', evidence: ['e'],
      choices: [{ label: 'No, keep the list as it is', description: 'The list stays.' }, { label: 'Show it in the list', description: 'The list shows the count.', image: 'a.png' }] } }); }
    return ok();
  } };
  const adapters = { agent, tracker: local({ db }) };
  const code = { ...Object.fromEntries(BUILD.steps.filter(s => s.run).map(s => [s.run, () => { ran.push(s.id); return 'ok'; }])), 'design.pageTicket': () => false, 'design.pageChanged': () => false };
  const go = async () => { let r; for (let i = 0; i < 14; i++) { r = await runJob(db, { run: 'D#1', runbook: BUILD, ticket: db.ticket('D'), adapters, code: { ...code, 'github.unlanded': () => true }, waits: { 'github.pr.merged': async () => true, 'github.deploy.done': async () => true } }); if (db.openQuestion('D') || r.state !== 'waiting') break; } return r; };
  await go();
  assert.equal(db.entries('D', 'question').length, 1);
  answer(db, 'D', { round: 1, choice, text });
  assert.equal((await go()).state, 'done', ran.join());
  assert.ok(ran.includes('look') && ran.includes('land'), ran.join());
  assert.deepEqual(db.runSteps('D#1').filter(s => s.output?.skipped && ['look', 'land', 'landed'].some(x => s.id.endsWith(x))), []);
});
