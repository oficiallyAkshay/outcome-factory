import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { asksLook } from '../src/roles.mjs';
import { ownerWords, stepsLine, OWNER_CAP } from '../src/design-gate.mjs';
import { restartCheck } from '../src/restart-gate.mjs';
import { createController } from '../src/controller.mjs';

const TPL = join(dirname(fileURLToPath(import.meta.url)), '..', 'template');
const DESIGN = JSON.parse(readFileSync(join(TPL, 'runbooks', 'design.json'), 'utf8'));
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] };
const TICKET = {
  title: 'Website shows its numbers in a look you approve',
  body: 'Work in two steps. 1. Looks, live. Build 2 or 3 different looks of the numbers block as live pages on this site, using clearly marked sample numbers. Raise one question to the owner with an openable live link and a picture for each look, say what each look shows, and stop. 2. Build the pick.',
};
const YES = '{"look":true,"why":"it draws the numbers block"}';

// A ticket with its default-job run, and a stub model whose replies come in turn (the last repeats).
function setup({ ticket = {}, replies = [YES], policy } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'P', source: 's', job: 'build', intent: 'open', ...TICKET, ...ticket });
  db.startRun({ id: 'P#1', ticket: 'P', job: 'build' });
  const calls = [], steps = [];
  const agent = {
    complete: async p => { calls.push(p); const r = replies[Math.min(calls.length, replies.length) - 1]; if (r instanceof Error) throw r; return r; },
    run: async ({ step }) => { steps.push(step.id); return { status: 'done', result: 'ok' }; },
  };
  const adapters = { agent, tracker: local({ db }) };
  const go = () => runJob(db, { run: 'P#1', runbook: BUILD, ticket: db.ticket('P'), adapters, code: builtins(adapters).code, designJob: 'design', ...(policy && { policy }) });
  return { db, go, calls, steps };
}

test('a page ticket the phrase list misses takes the design job before its first step, with a note', async () => {
  assert.equal(asksLook(TICKET), false);
  const { db, go, calls, steps } = setup();
  const r = await go();
  assert.deepEqual([r.state, r.by, r.moved], ['withdrawn', 'moved', 'design']);
  assert.equal(calls.length, 1);
  assert.deepEqual(steps, [], 'no build step ran');
  assert.equal(db.ticket('P').job, 'design');
  assert.equal(db.openQuestion('P'), null);
  assert.ok(db.entries('P', 'note').some(e => /runs the design job, because it draws the numbers block/.test(e.body.text)));
  db.moveRun('P#1', ['running'], 'cancelled', { reason: 'withdrawn', by: 'moved' });
  assert.equal(restartCheck(db, db.ticket('P')).ok, true);
});

test('a ticket with an earlier finished run takes the design job too', async () => {
  const { db, go } = setup();
  db.moveRun('P#1', ['running'], 'done');
  db.startRun({ id: 'P#2', ticket: 'P', job: 'build' });
  const adapters = { tracker: local({ db }), agent: { complete: async () => YES } };
  const r = await runJob(db, { run: 'P#2', runbook: BUILD, ticket: db.ticket('P'), adapters, designJob: 'design' });
  assert.equal(r.moved, 'design');
});

test('a later tracker update keeps the design job, also after runs', async () => {
  const { db, go } = setup();
  await go();
  db.moveRun('P#1', ['running'], 'cancelled', { reason: 'withdrawn', by: 'moved' });
  const adapters = { tracker: local({ db }), agent: { run: async () => new Promise(() => {}) } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 0 }], slots: 0, runbooks: { build: BUILD, design: DESIGN }, code, waits, adapters });
  db.addEvent({ key: 'u1', source: 's', type: 'ticket.upsert', ticket: 'P', payload: { id: 'P', source: 's', job: 'build', intent: 'open', ...TICKET } });
  await c.tick();
  assert.equal(db.ticket('P').job, 'design');
});

test('a job: label, an audit, a gate, a revert and a ticket that names no page stay, with no model call', async () => {
  for (const ticket of [{ labels: ['job:build'] }, { title: 'Audit the website' }, { kind: 'gate' }, { roles: ['revert'] }, { title: 'Fix the retry', body: 'It loops.' }]) {
    const { db, go, calls, steps } = setup({ ticket });
    assert.equal((await go()).state, 'done', JSON.stringify(ticket));
    assert.equal(calls.length, 0);
    assert.deepEqual(steps, ['make']);
    assert.equal(db.ticket('P').job, 'build');
  }
});

test('a false answer stays a build and is not asked twice', async () => {
  const { db, go, calls } = setup({ replies: ['{"look":false,"why":"a deploy"}'] });
  assert.equal((await go()).state, 'done');
  db.moveRun('P#1', ['running'], 'done');
  db.startRun({ id: 'P#2', ticket: 'P', job: 'build' });
  const adapters = { tracker: local({ db }), agent: { complete: async () => { calls.push('again'); return YES; }, run: async () => ({ status: 'done', result: 'ok' }) } };
  assert.equal((await runJob(db, { run: 'P#2', runbook: BUILD, ticket: db.ticket('P'), adapters, designJob: 'design' })).state, 'done');
  assert.equal(calls.length, 1);
});

test('the routing prompt says that publishing an already built page is no design work, and building a picked look is', async () => {
  const { go, calls } = setup();
  await go();
  assert.match(calls[0], /Answer false when the work only publishes, deploys or releases a page that is already built, also when the ticket names the approved look or a comparison with it/);
  assert.match(calls[0], /also when the look was already picked and is now to be built/);
});

test('a reply that is not JSON is asked once more, then the ticket takes the design job', async () => {
  const { go, calls } = setup({ replies: ['maybe'] });
  assert.equal((await go()).moved, 'design');
  assert.equal(calls.length, 2);
});

test('a call that fails holds the step, and a run whose tries are spent goes on as a build with a note', async () => {
  const { db, go, steps } = setup({ replies: [new Error('the model is down')], policy: { transientTries: 2 } });
  const first = await go();
  assert.deepEqual([first.state, first.kind], ['waiting', 'transient']);
  assert.deepEqual(steps, []);
  assert.equal((await go()).state, 'done');
  assert.deepEqual(steps, ['make']);
  assert.ok(db.entries('P', 'note').some(e => /runs as a build: the model is down/.test(e.body.text)));
});

test('the owner\'s words hold each answer and note, leave out engine decisions, and keep the newest under the cap', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'P', source: 's', job: 'build' });
  const add = (kind, key, body, round) => db.addEntry({ ticket: 'P', kind, key, body, ...(round && { round }) });
  add('question', 'q1', { text: 'Which look?' }, 1);
  add('answer', 'a1', { choice: 'Quiet', text: 'keep the header' }, 1);
  add('question', 'q2', { text: 'Run again?' }, 2);
  add('answer', 'a2', { choice: 'Yes', text: '', note: 'decided by the engine' }, 2);
  add('note', 'n:P:1', { text: 'no grey text' });
  add('note', 'other', { text: 'engine note' });
  const words = ownerWords(db, 'P');
  assert.match(words, /Which look\?\nAnswer: Quiet: keep the header[\s\S]*no grey text/);
  assert.doesNotMatch(words, /Run again|engine note/);
  add('note', 'n:P:2', { text: 'x'.repeat(OWNER_CAP - 5) });
  assert.match(ownerWords(db, 'P'), /\(2 older left out\)\nxxx/);
});

// One step of a real agent adapter; returns the prompt it was sent.
async function promptOf({ step, runbook = DESIGN, designSkill, db = open(':memory:') }) {
  let prompt;
  const run = async (cmd, args, { input }) => { prompt = input; return 'RESULT: {"status":"done","result":"ok","leftOut":[]}'; };
  const agent = cliAgent({ preset: 'codex', run, home: TPL, ...(designSkill && { designSkill }), promptBudget: 1 });
  db.upsertTicket({ id: 'P', source: 's', job: 'design' });
  db.startRun({ id: 'r1', ticket: 'P', job: 'design' });
  const s = DESIGN.steps.find(x => x.id === step);
  await agent.run({ db, run: 'r1', runbook, step: s, index: s.index, ticket: { id: 'P', ...TICKET }, outputs: {} });
  return prompt;
}

test('the brief step holds the earlier answers, and each design step loads the design skill only when set', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'P', source: 's', job: 'design' });
  db.addEntry({ ticket: 'P', kind: 'question', key: 'q1', round: 1, body: { text: 'Which look?' } });
  db.addEntry({ ticket: 'P', kind: 'answer', key: 'a1', round: 1, body: { choice: 'Quiet', text: 'bigger numbers' } });
  assert.match(await promptOf({ step: 'brief', db }), /The owner's own words[\s\S]*Answer: Quiet: bigger numbers/);
  for (const step of ['brief', 'draw', 'review', 'build', 'match']) {
    assert.match(await promptOf({ step, designSkill: 'taste' }), /load the skill taste and its taste and build files/, step);
    assert.doesNotMatch(await promptOf({ step }), /load the skill/, step);
  }
});

test('the drawing goes on in the session of the brief, the steps after it go on in it too, and the reviewers are fresh', () => {
  const of = id => DESIGN.steps.find(s => s.id === id).session;
  assert.deepEqual(['draw', 'ask', 'build', 'land', 'review', 'match'].map(of), ['brief', 'draw', 'draw', 'build', undefined, undefined]);
  assert.doesNotMatch(stepsLine({}, DESIGN), /build|match/);
});

// A design run with its drawing already done: what each step after it does.
function built(match) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'P', source: 's', job: 'design', intent: 'open', ...TICKET });
  db.startRun({ id: 'P#1', ticket: 'P', job: 'design' });
  const seen = [], heard = [], n = {};
  const agent = { run: async ({ step, instructions }) => {
    seen.push(step.id);
    if (step.id === 'build') heard.push(instructions.join('\n'));
    const list = step.id === 'match' ? match : [{}], i = (n[step.id] = (n[step.id] ?? 0) + 1) - 1;
    return { status: 'done', result: 'ok', ...list[Math.min(i, list.length - 1)] };
  } };
  const adapters = { agent, tracker: local({ db }) };
  const code = { ...builtins(adapters).code, 'github.unlanded': () => true, 'design.judged': () => 'ok', 'design.seal': () => ({ pass: true }), 'github.look': () => { seen.push('look'); return 'ok'; }, 'tracker.comment': () => null };
  const runbook = { ...DESIGN, steps: DESIGN.steps.filter(s => s.id !== 'landed') };
  const go = async () => { let r; for (let i = 0; i < 12; i++) { r = await runJob(db, { run: 'P#1', runbook, ticket: db.ticket('P'), adapters, code }); if (r.state !== 'waiting' || db.openQuestion('P')) break; } return r; };
  return { db, go, seen, heard };
}

test('a failed check goes back to build with its faults, and only a passed one reaches look and land', async () => {
  const fail = { design: { pass: false, reviewed: ['a.png'], faults: ['the numbers are cut at phone width'] } };
  const pass = { design: { pass: true, reviewed: ['a.png'] } };
  const { go, seen, heard } = built([fail, {}, pass]);
  await go();
  assert.match(heard[1], /the numbers are cut at phone width/);
  assert.match(heard[2], /the check did not pass/);
  assert.equal(seen.filter(s => s === 'look').length, 1);
  assert.ok(seen.indexOf('look') > seen.lastIndexOf('match') && seen.indexOf('land') > seen.indexOf('look'));
});

test('a check that never passes reaches neither look nor land', async () => {
  const { go, seen } = built([{}]);
  await go();
  assert.ok(!seen.includes('look') && !seen.includes('land'));
});

test('the owner\'s no at the look goes to the step that builds, never to a reviewer', async () => {
  const no = () => { throw Object.assign(new Error('no'), { sendBack: 'The owner said no.' }); };
  for (const [runbook, builder] of [[DESIGN, 'build'], [JSON.parse(readFileSync(join(TPL, 'runbooks', 'build.json'), 'utf8')), 'make']]) {
    const db = open(':memory:');
    db.upsertTicket({ id: 'P', source: 's', job: runbook.id, intent: 'open', ...TICKET });
    db.startRun({ id: 'P#1', ticket: 'P', job: runbook.id });
    const heard = [];
    const agent = { run: async ({ step, instructions }) => { if (instructions.join().includes('said no')) heard.push(step.id); return { status: 'done', result: 'ok' }; } };
    let said = false;
    const adapters = { agent, tracker: local({ db }) };
    const code = { ...builtins(adapters).code, 'design.pageTicket': () => false, 'design.pageChanged': () => true, 'github.unlanded': () => true, 'repo.check': () => 'ok', 'design.pageCheck': () => 'ok', 'design.judged': () => 'ok', 'design.seal': () => 'ok', 'design.matched': () => 'ok',
      'github.look': () => (said ? 'ok' : (said = true, no())), 'tracker.comment': () => null };
    const waits = { 'github.pr.merged': () => true, 'github.deploy.done': () => true };
    for (let i = 0; i < 6; i++) if ((await runJob(db, { run: 'P#1', runbook, ticket: db.ticket('P'), adapters, code, waits })).state !== 'waiting') break;
    assert.equal(heard[0], builder, runbook.id);
  }
});

test('a ticket that says it has no screen, look or page is not look work', () => {
  const engineOnly = { title: 'Pass a done audit', body: 'Owner review: yes\nIt has no screen, no look and no page to open.' };
  assert.equal(asksLook(engineOnly), false);
  assert.equal(asksLook({ title: 'Pass a done audit', body: 'Owner review: yes\nDraw the page. It has no screen today.' }), true);
});
