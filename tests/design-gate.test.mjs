import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { designFaults, boardFaults, stepsLine, lookJobOf } from '../src/design-gate.mjs';
import { answer } from '../src/questions.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

const RUNBOOK = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'template', 'runbooks', 'design.json'), 'utf8'));
const BRIEF = { design: { brief: { rules: ['docs/design/rules.md'], approved: ['the v2 board look'], platform: 'web, 1440 and 390 px' }, board: [{ source: 'https://example.com/ref', note: 'quiet density' }], area: { product: [{ id: 'board', name: 'Board' }], changes: [], affects: [], requirements: ['The board stays calm'] } } };
const DRAW = { design: { direction: 'quiet', pictures: ['a.png', 'b.png'] } };
const CHECKED = [{ requirement: 1, result: 'met' }];
const PASS = { design: { pass: true, checked: CHECKED, reviewed: ['a.png', 'b.png'] } };
const FAIL = { design: { pass: false, checked: CHECKED, reviewed: ['a.png', 'b.png'], faults: ['the header is cut'] } };
const ASK = Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Which look do you pick?', suggestion: 'Quiet', evidence: ['review passed'], choices: [
  { label: 'Quiet', description: 'A calm board with few lines.', image: 'a.png' }, { label: 'Loud', description: 'A dense board with bold bands.', image: 'b.png' }] } });
const ok = x => ({ status: 'done', result: 'ok', ...x });

// turns: step id -> the answers of its agent, one for each run of the step (the last repeats). A function runs first and then answers.
function setup(turns) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look for the board', job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  const dir = mkdtempSync(join(tmpdir(), 'design-'));
  writeFileSync(join(dir, 'a.png'), 'first picture');
  writeFileSync(join(dir, 'b.png'), 'second picture');
  const heard = [], used = {};
  const agent = { dir: async () => dir, run: async ({ step, instructions }) => {
    heard.push(instructions.join('\n'));
    const list = turns[step.id] ?? [], n = used[step.id] = (used[step.id] ?? 0) + 1;
    let t = list[Math.min(n, list.length) - 1];
    if (typeof t === 'function') t = t(dir);
    if (t instanceof Error) throw t;
    return t;
  } };
  const adapters = { agent, tracker: local({ db }) };
  const once = () => runJob(db, { run: 'D#1', runbook: RUNBOOK, ticket: db.ticket('D'), adapters, code: builtins(adapters).code });
  // A redo ends a pass as waiting; the engine runs the job again at once, as here, until it waits on the owner or ends.
  const go = async () => { let r; for (let i = 0; i < 12; i++) { r = await once(); if (db.openQuestion('D') || r.state !== 'waiting') break; } return r; };
  return { db, go, heard, dir };
}
const full = (more = {}) => ({ brief: [ok(BRIEF)], draw: [ok(DRAW)], review: [ok(PASS)], final: [ok(PASS)], ask: [ASK], ...more });

test('a look question with the brief, the board and a passed review is asked, with the line of steps that ran', async () => {
  const { db, go } = setup(full());
  assert.equal((await go()).state, 'waiting');
  const q = db.openQuestion('D').body;
  assert.match(q.body, /Steps that ran: brief, draw, review, final pass, review sealed\. Not run: none\./);
  assert.equal(q.choices.length, 2);
});

test('a look question with no brief is refused, and the refusal names the missing part', async () => {
  const none = { design: { board: BRIEF.design.board } };
  const { db, go, heard } = setup(full({ brief: [ok(none)] }));
  await go();
  assert.equal(db.openQuestion('D'), null);
  assert.ok(heard.some(h => /cannot show the owner a look: the brief lacks the design rules it read, the approved work it studied, the platform standard/.test(h)));
});

test('a look question whose brief step wrote no design is asked once the brief is written, and the brief step is told at once', async () => {
  const { db, go, heard } = setup(full({ brief: [ok({ note: 'merged', design: { area: BRIEF.design.area } }), ok(BRIEF)] }));
  assert.equal((await go()).state, 'waiting');
  assert.ok(heard.some(h => /Your design brief is not whole.*"design"/.test(h)), 'the brief agent is told what to write');
  assert.equal(db.openQuestion('D').body.choices.length, 2);
});

test('a look question with no reference board is refused, and the refusal names it', async () => {
  const none = { design: { brief: BRIEF.design.brief, board: [{ source: 'a hunch', note: 'x' }] } };
  const { db, go, heard } = setup(full({ brief: [ok(none)] }));
  await go();
  assert.equal(db.openQuestion('D'), null);
  assert.ok(heard.some(h => /the reference board has no real reference/.test(h)));
});

test('a reference may say where in the file to look, and words with no file are still no reference', () => {
  const faults = source => boardFaults({ brief: { design: { board: [{ source, note: 'the rows are fixed' }] } } }).length;
  for (const real of ['page/insights.css', 'page/insights.css line 32 (.grid)', 'page/insights.css:32', '`page/insights.css`', 'https://example.com/a']) assert.equal(faults(real), 0, real);
  for (const none of ['a hunch', 'e.g. a quiet page', 'the page as it is.', '']) assert.equal(faults(none), 1, none);
});

test('a look question with no passed review is refused: the review goes back to the drawing, never to the owner', async () => {
  const { db, go, heard } = setup(full({ review: [ok(FAIL), ok(FAIL), ok(FAIL), ok(PASS)] }));
  assert.equal((await go()).state, 'waiting');
  assert.ok(heard.some(h => /The review failed \(the header is cut\)/.test(h)), 'a failed review is sent back to the drawing');
  assert.ok(heard.some(h => /failed 3 times for the direction "quiet".*Drop this direction.*new idea/.test(h)), 'the third failed review drops the direction');
  assert.match(db.openQuestion('D').body.body, /review \(passed after 4\)/);
});

test('a question without any sealed review is refused with that part named', () => {
  assert.deepEqual(designFaults({ brief: ok(BRIEF), seal: undefined }, ['h1']), ['no passed review by a fresh agent that did not draw the pictures']);
  const names = new Map([['h2', 'b.png']]);
  assert.match(designFaults({ brief: ok(BRIEF), seal: { pass: true, sealed: ['h1'] } }, ['h1', 'h2'], names)[0], /changed or added after the review.*b\.png/);
  assert.match(stepsLine({ brief: {} }, RUNBOOK), /Steps that ran: brief\. Not run: draw \(not reached\), review \(not reached\), final \(not reached\), seal \(not reached\)\./);
});

test('a picture changed after the review is refused until it is reviewed again', async () => {
  const change = dir => { writeFileSync(join(dir, 'b.png'), 'second picture, redrawn after the review'); return ASK; };
  const { db, go, heard } = setup(full({ ask: [change] }));
  await go();
  assert.equal(db.openQuestion('D'), null, 'the owner is not asked');
  assert.ok(heard.some(h => /a picture was changed or added after the review and needs a new review: b\.png/.test(h)));
});

test('a ticket whose result is a look the owner picks takes the design job when the config names one', async () => {
  const { ticketRules } = await import('../adapters/tracker/core.mjs');
  const rules = ticketRules({ designJob: 'design' });
  assert.equal(rules.jobOf([], { title: 'Mock up the board look', body: 'Show three designs and ask which to build.' }), 'design');
  assert.equal(rules.jobOf([], { title: 'Fix the retry', body: 'The retry loops.' }), 'build');
  assert.equal(rules.jobOf(['job:build'], { title: 'Mock up the board look', body: 'Owner review: yes' }), 'build', 'a job label wins');
  assert.equal(ticketRules().jobOf([], { title: 'Mock up the board look', body: 'Owner review: yes' }), 'build', 'no design job, no change');
});

test('a page changed inside a build is refused without the brief, the board or a passed review, each named', async () => {
  const { pageFaults, pageTicket, pageFiles } = await import('../src/design-gate.mjs');
  const full = { pagebrief: ok(BRIEF), pagereview: ok(PASS) };
  assert.deepEqual(pageFaults(full), []);
  assert.match(pageFaults({ pagereview: ok(PASS) }).join(';'), /the brief lacks.*reference board has no real reference/);
  assert.match(pageFaults({ pagebrief: ok(BRIEF), pagereview: ok(FAIL) })[0], /did not pass: the header is cut/);
  assert.deepEqual(pageFaults({ pagereview: { design: { ...BRIEF.design, pass: true } } }), [], 'the reviewer may write the brief');
  assert.equal(pageTicket({ title: 'Fix the retry', body: 'It loops.' }), false);
  assert.equal(pageTicket({ title: 'Change the board page', body: '' }), true);
  assert.deepEqual(pageFiles(['a.css', 'b.mjs'], f => /\.css$/.test(f)), ['a.css']);
});

test('the build runbook holds the page brief and review as steps that run only for a page', () => {
  const build = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'template', 'runbooks', 'build.json'), 'utf8'));
  const ids = build.steps.map(s => s.id);
  assert.ok(ids.indexOf('pagebrief') < ids.indexOf('make') && ids.indexOf('make') < ids.indexOf('pagereview') && ids.indexOf('pagereview') < ids.indexOf('pagecheck') && ids.indexOf('pagecheck') < ids.indexOf('look') && ids.indexOf('look') < ids.indexOf('land'));
  assert.equal(build.steps.find(s => s.id === 'pagecheck').onFail, 'make');
  const code = builtins({}).code;
  for (const s of build.steps.filter(s => s.when || s.run)) assert.ok(code[s.when ?? s.run], s.when ?? s.run);
  assert.equal(code['design.pageCheck']({ outputs: { pagereview: { skipped: true } } }), 'no page changed');
  assert.throws(() => code['design.pageCheck']({ outputs: { pagereview: ok(PASS) } }), e => /brief lacks/.test(e.reask));
});

test('a board that never set designJob still gives a look ticket the design job when it holds the design runbook', async () => {
  const { designJobFor } = await import('../src/design-gate.mjs');
  const { ticketRules } = await import('../adapters/tracker/core.mjs');
  const look = { title: 'Mock up the board look', body: 'Show three designs and ask which to build.' };
  const job = designJobFor({ kind: 'linear' }, { build: {}, design: {} });
  assert.equal(job, 'design');
  assert.equal(ticketRules({ designJob: job }).jobOf([], look), 'design');
  assert.equal(designJobFor({ kind: 'linear' }, { build: {} }), null, 'no design runbook, no design job');
  assert.equal(designJobFor({ designJob: 'looks' }, { design: {} }), 'looks', 'the config wins');
});

test('a board whose runbooks folder lacks the design file still loads the design runbook, so its look tickets take the design job', async () => {
  const { loadConfig } = await import('../src/config.mjs');
  const { designJobFor } = await import('../src/design-gate.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'of-design-'));
  writeFileSync(join(dir, 'outcome-factory.json'), JSON.stringify({ runbooks: 'runbooks' }));
  const cfg = loadConfig(join(dir, 'outcome-factory.json'));
  assert.deepEqual(cfg.runbooks.design.steps.map(s => s.id), ['brief', 'audit', 'draw', 'review', 'judged', 'final', 'seal', 'ask', 'build', 'check', 'match', 'matched', 'look', 'land', 'landed', 'report']);
  const tpl = join(dirname(fileURLToPath(import.meta.url)), '..', 'template');
  assert.ok(cfg.runbooks.design.steps.find(s => s.id === 'brief').index.startsWith(tpl), 'the instruction file resolves under the engine template folder');
  assert.equal(designJobFor({ kind: 'linear' }, cfg.runbooks), 'design');
});

test('a look ticket that reaches a local board as a plain build takes the design job, once, and only before a run', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open(':memory:');
  const adapters = { tracker: local({ db }), agent: { run: async () => ({ status: 'done', result: 'x' }) } };
  const { code, waits } = builtins(adapters);
  const runbooks = { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] }, design: { id: 'design', steps: [{ id: 'brief', kind: 'agent', index: '/d.md' }] } };
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, runbooks, code, waits, adapters });
  let n = 0;
  const send = (id, extra) => db.addEvent({ key: `e${++n}`, source: 's', type: 'ticket.upsert', ticket: id, payload: { id, source: 's', job: 'build', intent: 'open', repo: 'r', ...extra } });
  send('L-1', { title: 'Mock up the board look', body: 'Show three designs and ask which to build.' });
  send('L-2', { title: 'Fix the retry', body: 'The retry loops.' });
  send('L-3', { title: 'Mock up the board look', body: 'Show three designs and ask which to build.', labels: ['job:build'] });
  await c.tick();
  assert.equal(db.ticket('L-1').job, 'design');
  assert.equal(db.ticket('L-2').job, 'build');
  assert.equal(db.ticket('L-3').job, 'build', 'a job label wins');
});

test('an audit set to Owner review: yes keeps the default job; a real look ticket takes the design job', () => {
  const runbooks = { design: {} };
  const audit = { title: 'Audit the board pages', job: 'build', body: 'Owner review: yes\nShow the pages and pictures and ask the owner to pick.' };
  assert.equal(lookJobOf(audit, { runbooks }), null);
  const look = { title: 'New logo mock-ups', job: 'build', body: 'Owner review: yes\nDraw three logo designs.' };
  assert.equal(lookJobOf(look, { runbooks }), 'design');
});

test('a ticket rule keeps an audit set to Owner review: yes on the default job; a real look ticket takes the design job', async () => {
  const { ticketRules } = await import('../adapters/tracker/core.mjs');
  const rules = ticketRules({ designJob: 'design' });
  const audit = { title: 'Audit the board pages', body: 'Owner review: yes\nShow the pages and pictures and ask the owner to pick.' };
  assert.equal(rules.jobOf([], audit), 'build');
  const look = { title: 'New logo mock-ups', body: 'Owner review: yes\nDraw three logo designs.' };
  assert.equal(rules.jobOf([], look), 'design');
});

test('the design runbook lands commits its run leaves off main, through the build landing steps', async () => {
  const { landingWait, landerOf } = await import('../src/landing.mjs');
  const ids = RUNBOOK.steps.map(s => s.id);
  const build = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'template', 'runbooks', 'build.json'), 'utf8'));
  const same = id => ({ ...build.steps.find(s => s.id === id) });
  const mine = id => RUNBOOK.steps.find(s => s.id === id);
  assert.ok(ids.indexOf('ask') < ids.indexOf('look') && ids.indexOf('look') < ids.indexOf('land') && ids.indexOf('land') < ids.indexOf('landed') && ids.indexOf('landed') < ids.indexOf('report'));
  assert.equal(mine('look').run, same('look').run);
  assert.equal(mine('land').when, 'github.unlanded');
  assert.equal(mine('landed').until, same('landed').until);
  assert.equal(landingWait(RUNBOOK)?.id, 'landed');
  assert.equal(landerOf(RUNBOOK)?.id, 'land');
});

test('a brief step that asks a look question is told to write the brief and not ask, and the run ends with no question from it', async () => {
  const { db, go, heard } = setup(full({ brief: [ASK, ok(BRIEF)] }));
  const r = await go();
  assert.notEqual(r.state, 'failed');
  assert.ok(heard.some(h => /Do not ask a question in this step.*"design"/.test(h)), 'the brief agent is told to write the brief, not to ask');
  const q = db.openQuestion('D').body;
  assert.match(q.body, /Steps that ran: brief, draw, review, final pass, review sealed\./, 'the only question is the ask step\'s, after the whole method');
});

test('a crop of a reviewed picture is no change after the review: the look question is asked, and a crop of an unreviewed one is refused', () => {
  const names = new Map([['c1', 'none-bg-crop.png'], ['c2', 'night-bg-crop.png'], ['c3', 'other-crop.png']]);
  const seal = { pass: true, sealed: ['h1'], names: ['none-bg.png', 'night-bg.png'] };
  assert.deepEqual(designFaults({ brief: ok(BRIEF), seal }, ['c1', 'c2'], names).filter(f => /changed or added/.test(f)), []);
  assert.match(designFaults({ brief: ok(BRIEF), seal }, ['c1', 'c3'], names).join(), /changed or added after the review.*other-crop\.png/);
});

test('the ask step that crops the reviewed pictures is asked, not refused three times', async () => {
  const crop = dir => { writeFileSync(join(dir, 'a-crop.png'), 'cut of a'); writeFileSync(join(dir, 'b-crop.png'), 'cut of b'); return Object.assign(new Error('blocked'), { blocked: true, question: { ...ASK.question, choices: [
    { label: 'Quiet', description: 'A calm board with few lines.', image: 'a-crop.png' }, { label: 'Loud', description: 'A dense board with bold bands.', image: 'b-crop.png' }] } }); };
  const { db, go } = setup(full({ ask: [crop] }));
  await go();
  assert.ok(db.openQuestion('D'), 'the owner is asked');
});

test('a replay of the real names: a crop named off the reviewed picture is refused with the exact name to use, and that name passes', () => {
  const seal = { pass: true, sealed: ['h1'], names: ['none-desktop-controls.png', 'night-desktop-preview.png'] };
  const refused = designFaults({ brief: ok(BRIEF), seal }, ['c1'], new Map([['c1', 'none-bg-crop.png']])).join();
  assert.match(refused, /changed or added after the review.*none-bg-crop\.png/);
  assert.match(refused, /none-desktop-controls-crop\.png/);
  assert.deepEqual(designFaults({ brief: ok(BRIEF), seal }, ['c1', 'c2'], new Map([['c1', 'none-desktop-controls-crop.png'], ['c2', 'night-desktop-preview-crop.png']])).filter(f => /changed or added/.test(f)), []);
});

test('a picture from no reviewed picture is still refused, whatever its name ends in', () => {
  const seal = { pass: true, sealed: ['h1'], names: ['none-desktop-controls.png'] };
  assert.match(designFaults({ brief: ok(BRIEF), seal }, ['c9'], new Map([['c9', 'stranger-crop.png']])).join(), /changed or added after the review.*stranger-crop\.png/);
});

test('a crop named after a reviewed picture whose name holds a width passes, as the refusal told the agent to name it', () => {
  const seal = { pass: true, sealed: ['h1'], names: ['dashboard-space-900.png', 'dashboard-memory-900.png', 'dashboard-count-900.png'] };
  const names = new Map([['c1', 'dashboard-space-900-crop.png'], ['c2', 'dashboard-memory-900-crop.png'], ['c3', 'dashboard-count-900-crop.png']]);
  assert.deepEqual(designFaults({ brief: ok(BRIEF), seal }, ['c1', 'c2', 'c3'], names).filter(f => /changed or added/.test(f)), []);
});

test('a draw step that names a picture it did not keep goes back to the drawing at once, with no review and no failed round', async () => {
  const gone = { design: { direction: 'quiet', pictures: ['a.png', 'gone.png', 'page.html'] } };
  const { db, go, heard } = setup(full({ draw: [ok(gone), ok(DRAW)] }));
  assert.equal((await go()).state, 'waiting');
  assert.match(heard[2], /design\.pictures names files that are not kept: gone\.png, page\.html\./);
  assert.match(heard[2], /under \.report\/design\//); // a cell brings back the pictures of this folder alone
  assert.equal(db.entries('D', 'note').filter(e => e.key.startsWith('design-fail:')).length, 0);
  assert.match(db.openQuestion('D').body.body, /review sealed/);
  assert.equal(db.entries('D', 'instruction').filter(e => e.key.startsWith('drawn-missing:')).length, 1);
});

test('the same missing files are sent back once; the next time the review runs and the seal refuses as before', async () => {
  const gone = { design: { direction: 'quiet', pictures: ['a.png', 'gone.png'] } };
  const { db, go } = setup(full({ draw: [ok(gone), ok(gone), ok(DRAW)] }));
  await go();
  assert.equal(db.entries('D', 'instruction').filter(e => e.key.startsWith('drawn-missing:')).length, 1);
  assert.equal(db.entries('D', 'note').filter(e => e.key.startsWith('design-fail:')).length, 1);
});

test('a passed review with minor faults is sealed with them', async () => {
  const { db, go } = setup(full({ review: [ok({ design: { ...PASS.design, minor: ['the label wraps'] } })] }));
  await go();
  assert.deepEqual(db.step('D#1', 'design/seal').output.minor, ['the label wraps']);
});

// The prompt a real agent adapter sends for a design step.
async function promptOf(step, outputs, db = open(':memory:')) {
  let prompt;
  const run = async (cmd, args, { input }) => { prompt = input; return 'RESULT: {"status":"done","result":"ok","leftOut":[]}'; };
  const tpl = join(dirname(fileURLToPath(import.meta.url)), '..', 'template');
  db.upsertTicket({ id: 'P', source: 's', job: 'design' });
  db.startRun({ id: 'r1', ticket: 'P', job: 'design' });
  const s = RUNBOOK.steps.find(x => x.id === step);
  await cliAgent({ preset: 'codex', run, home: tpl }).run({ db, run: 'r1', runbook: RUNBOOK, step: s, index: s.index, ticket: db.ticket('P'), outputs });
  return prompt;
}

test('the second review is given the faults of the earlier rounds, also under another direction name, and the first is not', async () => {
  const outputs = { draw: ok(DRAW) };
  assert.doesNotMatch(await promptOf('review', outputs), /Earlier rounds named/);
  const db = open(':memory:');
  db.upsertTicket({ id: 'P', source: 's', job: 'design' });
  db.addEntry({ ticket: 'P', kind: 'note', key: 'design-fail:r1:quiet:1', body: { text: 'the header is cut' } });
  db.addEntry({ ticket: 'P', kind: 'note', key: 'design-fail:r1:loud:1', body: { text: 'the count is wrong' } });
  const p = await promptOf('review', outputs, db);
  assert.match(p, /Earlier rounds named these faults[^\n]*\n- the header is cut\n- the count is wrong\n/);
});

test('the build step is told to fix the minor faults of the passed review', async () => {
  assert.match(await promptOf('build', { seal: { pass: true, sealed: ['h'], minor: ['the label wraps'] } }), /fix these while you build:\n- the label wraps/);
  assert.match(await promptOf('match', { seal: { pass: true, sealed: ['h'], minor: ['the label wraps'] } }), /check each in the built page:\n- the label wraps/);
});

test('after the owner answered a look question, three failed reviews keep his layout and drop no direction', async () => {
  const { db, go, heard } = setup(full({ review: [ok(FAIL), ok(FAIL), ok(FAIL), ok(PASS)] }));
  db.addEntry({ ticket: 'D', kind: 'question', key: 'q1', round: 1, body: { text: 'Which look?', choices: [{ label: 'Quiet', image: 'a'.repeat(64) }, { label: 'Loud', image: 'b'.repeat(64) }] } });
  answer(db, 'D', { round: 1, choice: 'Quiet', text: 'keep the layout, bigger numbers' });
  await go();
  assert.ok(heard.some(h => /failed 3 times.*keep the layout the owner saw/.test(h)));
  assert.ok(!heard.some(h => /Drop this direction/.test(h)));
});
