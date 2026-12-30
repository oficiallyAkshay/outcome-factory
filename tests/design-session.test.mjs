// One working session does all the work of a design run: a failed review, a restart, an answer and a look change go on in it, and each
// judge starts its own (src/runner.mjs, adapters/agent/cli.mjs, docs/design/parallel-design-runs.md). The shipped runbook, the real
// agent adapter and a fake claude that keeps its session ids.
import { OTHER } from '../src/tries.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { answer } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { cliAgent, sendBackPrompt } from '../adapters/agent/cli.mjs';
import { cutSession } from '../adapters/agent/resume.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { noHooks } from './fixtures/no-hooks.mjs';

noHooks({ before, after });
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNBOOK = JSON.parse(readFileSync(join(ROOT, 'template', 'runbooks', 'design.json'), 'utf8'));
const tmp = () => mkdtempSync(join(tmpdir(), 'of-design-session-'));
const IDS = ['home', 'list', 'settings'];
const SCREENS = IDS.map(id => ({ id, name: id, what: `shows ${id}`, states: ['full'] }));
const AREA = { product: SCREENS.map(({ id, name }) => ({ id, name })), changes: IDS.map(screen => ({ screen, parts: ['page'] })), affects: [], requirements: ['The count is whole.'] };
const BRIEF = { brief: { rules: ['r.md'], approved: ['the last look'], platform: 'web' }, board: [{ source: 'https://example.com/a', note: 'quiet' }], screens: SCREENS, area: AREA };
const DRAW = { direction: 'quiet', pictures: ['a.png', 'b.png'] };
const PASS = { pass: true, reviewed: ['a.png', 'b.png'], checked: [{ requirement: 1, result: 'met' }] };
const FAIL = { ...PASS, pass: false, faults: [{ screen: 'list', fault: 'the count is cut' }] };
const line = design => `RESULT: ${JSON.stringify({ status: 'done', result: 'ok', design })}`;
const ASK = `RESULT: ${JSON.stringify({ status: 'blocked', result: 'Which look do you pick?', suggestion: 'Quiet', evidence: ['review passed'], choices: [
  { label: 'Quiet', description: 'A calm board with few lines.', image: 'a.png' }, { label: 'Loud', description: 'A dense board with bold bands.', image: 'b.png' }] })}`;
const WHOLE = /Work on ticket D:/;

// The step a prompt is for: a helper, a whole prompt (its index file), or the lines a session goes on with.
function kindOf(p) {
  if (/Written by the owner:/.test(p)) return 'read';
  if (/Your task: write the shared style/.test(p)) return 'style';
  const screen = /Your task: draw one screen\.[\s\S]*?Screen: \S+ \((\w+)\)\./.exec(p);
  return screen ? `helper:${screen[1]}` : (/^Go on in this session from where you are, with the step (\w+)\./.exec(p) ?? /index\/design-(\w+)\.md/.exec(p))?.[1] ?? 'refused';
}

// `reviews`: the design of each review in turn, the last one repeating. `on(call)` may end a call another way: 'cut' (it dies after its
// init line), 'gone' (claude knows no such session), 'limit' (a rate limit before its first turn), 'plain' (it dies before its init line).
function rig({ reviews = [PASS], on = () => {}, ask = () => ASK } = {}) {
  const db = open(':memory:'), dir = tmp(), stateDir = tmp(), calls = [];
  const says = body => db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look for the board', body, job: 'design', intent: 'open' });
  says('Show the count.');
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  writeFileSync(join(dir, 'a.png'), 'first picture');
  writeFileSync(join(dir, 'b.png'), 'second picture');
  let ids = 0, reviewed = 0;
  const run = async (cmd, args, o) => {
    const i = args.indexOf('--resume'), resume = i < 0 ? null : args[i + 1], kind = kindOf(o.input);
    const session = resume ?? `S${++ids}`, call = { kind, resume, session, prompt: o.input, env: o.env };
    calls.push(call);
    const how = on(call, calls);
    const result = x => `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 3, session_id: session, usage: {}, ...x })}\n`;
    if (how === 'gone') return result({ subtype: 'error_during_execution', is_error: true, num_turns: 0, result: 'No conversation found with this session' });
    if (how === 'limit') return result({ is_error: true, num_turns: 0, api_error_status: 429, result: 'API Error: 429 rate limited' });
    if (how === 'spent') return result({ is_error: true, num_turns: 2, api_error_status: 400, result: 'Prompt is too long' });
    if (how === 'plain') throw new Error('claude exited 1');
    o.onStdout?.(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model: 'm' })}\n`);
    if (how === 'cut') throw new Error('claude was killed');
    if (kind === 'read') return result({ result: /blue/.test(o.input.split('Written by the owner:')[1].split('\n')[0]) ? 'CHANGE' : 'GO' });
    return result({ result: kind === 'style' || kind.startsWith('helper:') ? 'drawn' : kind === 'brief' ? line(BRIEF) : kind === 'draw' ? line(DRAW)
      : kind === 'review' ? line(reviews[Math.min(reviewed++, reviews.length - 1)]) : kind === 'final' ? line(PASS) : kind === 'ask' ? ask(calls) : line({}) });
  };
  const agent = cliAgent({ cwd: dir, home: join(ROOT, 'template'), run }, { stateDir });
  const adapters = { agent, tracker: local({ db }) };
  const code = { ...builtins(adapters).code, 'github.unlanded': () => false, 'tracker.comment': () => null };
  const once = () => runJob(db, { run: 'D#1', runbook: RUNBOOK, ticket: db.ticket('D'), adapters, code });
  const go = async () => { let r; for (let i = 0; i < 12; i++) { r = await once(); if (db.openQuestion('D') || r.state !== 'waiting') break; } return r; };
  const of = kind => calls.filter(c => c.kind === kind);
  const why = () => db.entries('D', 'resumed').map(e => e.body);
  return { db, says, agent, adapters, go, calls, of, why };
}
const helpers = w => w.calls.filter(c => c.kind === 'style' || c.kind.startsWith('helper:'));
const cutOnce = kind => { let left = 1; return c => (c.kind === kind && left-- > 0 ? 'cut' : undefined); };

test('a failed review goes on in the working session with its faults alone, and each judge starts a session of its own in every round', async () => {
  const w = rig({ reviews: [FAIL, PASS] });
  await w.go();
  assert.ok(w.db.openQuestion('D'), JSON.stringify(w.db.runSteps('D#1').at(-1)));
  const work = w.of('brief')[0].session, [first, second] = w.of('draw');
  assert.equal(helpers(w).length, 4, 'the helpers drew the first drawing and nothing after it');
  assert.equal(first.resume, work);
  assert.match(first.prompt, WHOLE);
  assert.match(first.prompt, /The helpers the engine started for this step/);
  assert.equal(second.resume, work);
  assert.doesNotMatch(second.prompt, WHOLE);
  assert.match(second.prompt, /^Go on in this session[\s\S]*the count is cut[\s\S]*OF_CAPTURE/);
  assert.ok(first.env.OF_CAPTURE && second.env.OF_CAPTURE, 'a draw step has the capture with helpers and without');
  assert.equal(w.of('ask')[0].resume, work);
  const judges = [...w.of('review'), ...w.of('final')];
  assert.equal(judges.length, 3);
  assert.ok(judges.every(c => c.resume === null));
  assert.equal(new Set([work, ...judges.map(c => c.session)]).size, 4);
  assert.deepEqual(w.why(), []);
});

test('an engine restart while the drawing runs goes on in the same session, and no finished helper runs again', async () => {
  const w = rig({ on: cutOnce('draw') });
  await w.go();
  if (!w.db.openQuestion('D')) await w.go();
  const work = w.of('brief')[0].session, draws = w.of('draw');
  assert.equal(draws.length, 2);
  assert.ok(draws.every(c => c.resume === work));
  assert.match(draws[1].prompt, WHOLE);
  assert.match(draws[1].prompt, /You began this step in this session before/);
  assert.equal(helpers(w).length, 4);
  assert.deepEqual(w.why(), []);
});

test('an owner answer goes to the working session as its words alone', async () => {
  const w = rig({ ask: calls => (calls.filter(c => c.kind === 'ask').length > 1 ? line({}) : ASK) });
  await w.go();
  answer(w.db, 'D', { round: 1, choice: 'Quiet' });
  await w.go();
  const work = w.of('brief')[0].session, second = w.of('ask')[1];
  assert.equal(second.resume, work);
  assert.doesNotMatch(second.prompt, WHOLE);
  assert.match(second.prompt, /^Go on in this session[\s\S]*Quiet/);
  assert.equal(w.of('build')[0].resume, work);
  assert.match(w.of('build')[0].prompt, WHOLE, 'the first start of a step sends its whole prompt');
});

test('a look change goes back to the working session, with no helper', async () => {
  // A note comes before the ask step starts again: with other steps' work in between, that line alone would not say what to do.
  const w = rig({ on: (c, calls) => { if (c.kind === 'final' && calls.filter(x => x.kind === 'final').length === 2) w.db.addEntry({ ticket: 'D', kind: 'instruction', key: 'late:D', body: { text: 'Name the font.' } }); } });
  await w.go();
  answer(w.db, 'D', { round: 1, text: 'make the header blue' });
  await w.go();
  const work = w.of('brief')[0].session, second = w.of('draw')[1];
  assert.equal(second.resume, work);
  assert.doesNotMatch(second.prompt, WHOLE);
  assert.match(second.prompt, /^Go on in this session[\s\S]*make the header blue/);
  assert.equal(helpers(w).length, 4);
  // The ask step starts again after other steps worked: it gets its whole prompt, in the same session.
  assert.equal(w.of('ask')[1].resume, work);
  assert.match(w.of('ask')[1].prompt, WHOLE);
  assert.match(w.of('ask')[1].prompt, /Name the font/);
});

test('a changed ticket text sends the whole prompt in the working session', async () => {
  // The redraw is cut, and the text changes before its next try.
  const w = rig({ reviews: [FAIL, PASS], on: (c, calls) => {
    if (c.kind !== 'draw' || calls.filter(x => x.kind === 'draw').length !== 2) return undefined;
    w.says('Show the count in green.');
    return 'cut';
  } });
  await w.go();
  if (!w.db.openQuestion('D')) await w.go();
  const second = w.of('draw')[2];
  assert.equal(second.resume, w.of('brief')[0].session);
  assert.match(second.prompt, WHOLE);
  assert.match(second.prompt, /Show the count in green\./);
  assert.match(second.prompt, /The ticket text changed since your last step/);
});

for (const how of ['gone', 'plain']) test(`a working session that does not start (${how}) gives one new session with the handover and the reason`, async () => {
  let lost = null;
  const w = rig({ reviews: [FAIL, PASS], on: (c, calls) => { if (c.kind === 'draw' && c.resume && calls.some(x => x.kind === 'review')) lost ??= c.resume; return lost && c.resume === lost ? how : undefined; } });
  await w.go();
  const [, tried, fresh] = w.of('draw'), work = w.of('brief')[0].session;
  assert.equal(tried.resume, work);
  assert.equal(fresh.resume, null);
  assert.match(fresh.prompt, WHOLE);
  assert.match(fresh.prompt, /An earlier session did the work of this design run so far/);
  const [e, ...more] = w.why();
  assert.deepEqual(more, []);
  assert.deepEqual([e.how, e.session], ['new session', work]);
  assert.match(e.why, how === 'gone' ? /^the session did not start: No conversation found/ : /^the session did not start: claude exited 1/);
  assert.equal(w.of('ask')[0].resume, fresh.session, 'the new session is the working session from then on');
});

test('a rate limit before the first turn loses no session: the next try goes on in it', async () => {
  let left = 1;
  const w = rig({ on: c => (c.kind === 'draw' && left-- > 0 ? 'limit' : undefined) });
  await w.go();
  const work = w.of('brief')[0].session;
  assert.ok(w.of('draw').length >= 1 && w.of('draw').every(c => c.resume === work));
  assert.deepEqual(w.why(), []);
});

test('a new working session that was cut goes on, before the older one it took over from', async () => {
  let gone = false, cut = false;
  const w = rig({ on: c => {
    if (c.kind !== 'draw' && c.kind !== 'refused') return undefined;
    if (c.resume === 'S1') { gone = true; return 'gone'; }
    if (gone && !c.resume && !cut) { cut = true; return 'cut'; }
    return undefined;
  } });
  await w.go();
  if (!w.db.openQuestion('D')) await w.go();
  const cutId = w.of('draw').find(c => !c.resume).session, next = w.calls[w.calls.findIndex(c => c.session === cutId) + 1];
  assert.equal(next.resume, cutId);
  assert.match(next.prompt, /^Handover from the run that stopped/);
  assert.equal(helpers(w).length, 4);
});

test('a judge never goes on in a session begun before the newest failed review, and does in one begun after it', async () => {
  const seen = [];
  for (const late of [false, true]) {
    const w = rig();
    const session = () => w.db.addEntry({ ticket: 'D', kind: 'session', key: 'session:D#1:review:1', body: { run: 'D#1', step: 'review', sessionId: 'OLD', machine: hostname(), account: null, folder: null } });
    if (!late) session();
    w.db.addEntry({ ticket: 'D', kind: 'note', key: 'design-fail:D#1:quiet:1', body: { text: 'x', round: 1, direction: 'quiet' } });
    if (late) session();
    assert.equal(cutSession(w.db, { ticket: 'D', step: 'review', run: 'D#1', machine: hostname() }).sessionId, 'OLD');
    await w.agent.run({ db: w.db, run: 'D#1', runbook: RUNBOOK, step: RUNBOOK.steps.find(s => s.id === 'review'), index: 'index/design-review.md', ticket: w.db.ticket('D'), outputs: { brief: { design: BRIEF }, draw: { design: DRAW } } });
    seen.push(w.calls[0].resume);
  }
  assert.deepEqual(seen, [null, 'OLD']);
});

test('a refused answer of a judge goes back to its own session', async () => {
  const w = rig({ reviews: [{ ...PASS, checked: [] }, PASS] });
  await w.go();
  const [first] = w.of('review'), back = w.calls[w.calls.indexOf(first) + 1];
  assert.equal(back.resume, first.session);
  assert.match(back.prompt, /^The engine refused your answer/);
});

test('a send-back that names the working session never takes a judge there', async () => {
  const w = rig({ on: c => { if (c.kind === 'draw') w.db.addEntry({ ticket: 'D', kind: 'instruction', key: 'late:D', body: { text: 'Look at the count.', session: c.session } }); } });
  await w.go();
  const next = w.calls[w.calls.indexOf(w.of('draw')[0]) + 1];
  assert.deepEqual([next.kind, next.resume], ['review', null]);
  assert.match(next.prompt, WHOLE);
});

test('the words of a send-back fit: a refusal redoes nothing, news goes on', () => {
  assert.match(sendBackPrompt(['fix the shape']), /^The engine refused your answer and saved nothing\. Do not redo any work\./);
  const news = sendBackPrompt(['the count is cut'], { goesOn: true });
  assert.match(news, /^Go on in this session from where you are\. Keep everything that is right and change only what these lines name/);
  assert.match(news, /the whole RESULT line again, with every field\.\n- the count is cut$/);
  assert.doesNotMatch(news, /refused/);
});

// A repository with an origin, and a stand-in job runner that keeps what it was sent.
function placed({ place = null, receiver = false, answers = {}, older = false } = {}) {
  const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  const root = tmp(), origin = join(root, 'origin.git'), repo = join(root, 'repo'), log = join(root, 'log.txt'), runner = join(root, 'runner.mjs');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, '.gitignore'), '.report/\n'); sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  writeFileSync(log, '');
  writeFileSync(runner, `import { readFileSync, writeFileSync } from 'node:fs';
const a = process.argv.slice(2), i = a.indexOf('--session'), prompt = readFileSync(0, 'utf8');
if (${older} && i >= 0) { process.stderr.write('[cell] unknown argument --session\\n'); process.exit(2); }
writeFileSync(${JSON.stringify(log)}, prompt);
writeFileSync(${JSON.stringify(`${log}.session`)}, i < 0 ? 'null' : readFileSync(a[i + 1], 'utf8'));
const said = ${JSON.stringify(answers)};
if (said.id) process.stderr.write('[cell] session ' + JSON.stringify(said) + '\\n');
process.stdout.write(${JSON.stringify(`${line(DRAW)}\n`)});
`);
  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look', job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  if (place) db.kv(`${PLACE}D#1`, place);
  const here = [];
  const run = async (cmd, args, o) => {
    if (cmd !== 'claude') return execFileSync(cmd, cmd === 'git' ? ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...args] : args, { cwd: o?.cwd, encoding: 'utf8', env: { ...process.env, ...o?.env } });
    here.push(o.input);
    return `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, session_id: 'HERE', usage: {}, result: line(DRAW) })}\n`;
  };
  const command = [process.execPath, runner];
  const agent = cliAgent({ repo, worktrees: join(root, 'wt'), base: 'origin/main', run, git: run, closed: async () => true, pushRules: { repo: 'o/r' },
    remoteSlots: { cmd: command, slots: 1, repos: ['repo'], ...(receiver && { receiver: { cmd: command } }) } });
  const go = (id, runbook = RUNBOOK, more = null) => agent.run({ db, run: 'D#1', runbook, step: { id, kind: 'agent' }, ticket: db.ticket('D'), outputs: { brief: { result: 'r', design: BRIEF } }, ...(more ?? (id === 'draw' && { follows: 'S1' })) });
  return { db, go, here, sent: () => readFileSync(log, 'utf8'), session: () => JSON.parse(readFileSync(`${log}.session`, 'utf8')) };
}

test('a run on another machine keeps its place, and its record says why the session is new', async () => {
  const w = placed({ place: 'remote' });
  await w.go('draw');
  assert.equal(w.here.length, 0);
  assert.match(w.sent(), /An earlier session did the work of this design run so far/);
  const [e, ...more] = w.db.entries('D', 'resumed').map(x => x.body);
  assert.deepEqual(more, []);
  assert.deepEqual([e.how, e.session, e.why], ['new session', 'S1', 'the session is on another machine: the engine\'s own']);
  assert.equal(w.session(), null, 'a session of this machine is never asked for on another');
});

// The draw step answered on the other machine in session S1; its review failed.
const failedThere = (w, place = OTHER) => {
  w.db.addEntry({ ticket: 'D', kind: 'proof', key: 'proof:D#1:draw:S1', body: { run: 'D#1', step: 'draw', sessionId: 'S1', place } });
  w.db.addEntry({ ticket: 'D', kind: 'instruction', key: 'redo:D#1:design/judged:1', body: { text: 'The date is cut off.' } });
};
const redraw = w => w.go('draw', RUNBOOK, { resume: 'S1', goesOn: true, instructions: ['The date is cut off.'] });

test('a failed review on another machine goes on in the same session there, with only the faults', async () => {
  const w = placed({ place: 'remote', answers: { id: 'S1', resumed: true } });
  failedThere(w);
  const out = await redraw(w);
  const s = w.session();
  assert.equal(s.id, 'S1');
  assert.match(s.prompt, /The date is cut off/);
  assert.match(s.prompt, /new checkout of the same branch/);
  assert.doesNotMatch(s.prompt, /Work on ticket D|An earlier session did the work/);
  assert.match(w.sent(), /Work on ticket D/, 'the whole prompt goes along for the case that the session is gone');
  assert.match(w.sent(), /An earlier session did the work of this design run so far/);
  assert.deepEqual([out.proof.sessionId, out.proof.place], ['S1', OTHER]);
  assert.deepEqual(w.db.entries('D', 'resumed'), []);
});

test('a session that is gone there is replaced in the same job, and the record says why', async () => {
  const w = placed({ place: 'remote', answers: { id: 'S2', resumed: false, why: 'No conversation found' } });
  failedThere(w);
  const out = await redraw(w);
  assert.deepEqual([out.proof.sessionId, out.proof.place], ['S2', OTHER]);
  const [e, ...more] = w.db.entries('D', 'resumed').map(x => x.body);
  assert.deepEqual(more, []);
  assert.deepEqual([e.how, e.session, e.why], ['new session', 'S1', 'the session did not start: No conversation found']);
});

test('an older job service still takes the job, with the whole prompt', async () => {
  const w = placed({ place: 'remote', older: true });
  failedThere(w);
  await redraw(w);
  assert.equal(w.session(), null);
  assert.match(w.sent(), /Work on ticket D/);
  assert.match(w.db.entries('D', 'resumed')[0].body.why, /does not go on in a session/);
});

test('a session of another machine is not used after the run moved, there or here', async () => {
  const moved = placed({ place: 'remote' });
  failedThere(moved, 'cell 3');
  await redraw(moved);
  assert.equal(moved.session(), null);
  assert.match(moved.db.entries('D', 'resumed')[0].body.why, /the session is on another machine: cell 3/);
  const home = placed();
  failedThere(home);
  await redraw(home);
  assert.equal(home.here.length, 1);
  assert.match(home.here[0], /Work on ticket D/);
  assert.match(home.db.entries('D', 'resumed')[0].body.why, new RegExp(`the session is on another machine: ${OTHER}`));
});

test('a working step of a design run stays out of the job receiver of this machine, and any other step may go there', async () => {
  const w = placed({ receiver: true });
  await w.go('brief');
  assert.equal(w.here.length, 1);
  assert.equal(w.sent(), '');
  assert.deepEqual(w.db.entries('D', 'resumed'), [], 'the first start of the brief is no lost session');
  const other = placed({ receiver: true });
  await other.go('brief', { id: 'other', steps: [{ id: 'brief', kind: 'agent' }] });
  assert.equal(other.here.length, 0);
  assert.notEqual(other.sent(), '');
});

const THANKS = { ticket: 'D', kind: 'instruction', key: 'n:D:7', body: { text: 'Thanks for the quick turn.' } };
const secondFinal = (c, calls) => c.kind === 'final' && calls.filter(x => x.kind === 'final').length === 2;

test('a session the model refuses for good is left once, for a new one that knows where the work stands', async () => {
  const w = rig({ reviews: [FAIL, PASS], on: (c, calls) => (c.resume === calls[0].session && calls.some(x => x.kind === 'review') ? 'spent' : undefined) });
  await w.go();
  assert.ok(w.db.openQuestion('D'));
  const old = w.of('brief')[0].session, late = w.calls.filter(c => c.kind === 'draw').slice(1);
  assert.deepEqual(late.map(c => c.resume), [old, null]);
  assert.equal(w.of('ask')[0].resume, late[1].session);
  assert.match(w.why()[0].why, /the session did not start: Prompt is too long/);
});

test('a note that comes while a judge works goes to that judge, never to the judge of an earlier round', async () => {
  const w = rig({ on: (c, calls) => { if (secondFinal(c, calls)) w.db.addEntry(THANKS); } });
  await w.go();
  answer(w.db, 'D', { round: 1, text: 'make the header blue' });
  await w.go();
  const back = w.of('refused').find(c => /Thanks for the quick turn/.test(c.prompt));
  assert.equal(back.resume, w.of('final')[1].session);
});

test('a step that a fault stopped before its prompt was sent gets the whole prompt at the next start, a note or not', async () => {
  const w = rig();
  await w.go();
  answer(w.db, 'D', { round: 1, text: 'make the header blue' });
  const run = w.agent.run.bind(w.agent);
  let left = 1;
  w.adapters.agent.run = a => {
    if (a.step.id !== 'ask' || left-- < 1) return run(a);
    w.db.addEntry(THANKS);
    throw Object.assign(new Error('the stopped job may still run'), { kind: 'transient' });
  };
  await w.go(); await w.go();
  const again = w.of('ask')[1];
  assert.equal(again.resume, w.of('brief')[0].session);
  assert.match(again.prompt, WHOLE);
  assert.match(again.prompt, /Thanks for the quick turn/);
});

test('a judge cut by a limit is not taken up again after the work was sent back, whatever the send-back was called', async () => {
  const w = rig(), { db } = w, add = (kind, key, body) => db.addEntry({ ticket: 'D', kind, key, body: { run: 'D#1', ...body } });
  add('session', 'session:D#1:build:1', { step: 'build', sessionId: 'W1', machine: hostname() });
  add('proof', 'proof:D#1:build:W1', { step: 'build', sessionId: 'W1', isError: false });
  add('session', 'session:D#1:match:1', { step: 'match', sessionId: 'M1', machine: hostname() });
  add('proof', 'proof:D#1:match:M1', { step: 'match', sessionId: 'M1', isError: true, subtype: 'success' });
  db.addEntry({ ticket: 'D', kind: 'instruction', key: 'taken-out:D:1', body: { text: 'Take the line out.' } });
  add('instruction', 'g:taken-out:D:1', { given: 'taken-out:D:1', step: 'design/build' });
  await w.agent.run({ db, run: 'D#1', runbook: RUNBOOK, step: RUNBOOK.steps.find(s => s.id === 'match'), index: 'index/design-match.md', ticket: db.ticket('D'), outputs: { brief: { design: BRIEF }, draw: { design: DRAW } } }).catch(() => {});
  assert.equal(w.calls[0].resume, null);
});
