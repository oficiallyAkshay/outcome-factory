// After a failed review only the faulty screens are drawn again, a required check that did not run never passes, and one final pass
// over all screens runs before the seal (docs/design/parallel-design-runs.md). The shipped runbook, the real agent adapter and a fake
// agent command.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { judgeReview, sealReview, redrawOf } from '../src/design-gate.mjs';
import { noHooks } from './fixtures/no-hooks.mjs';

noHooks({ before, after });
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNBOOK = JSON.parse(readFileSync(join(ROOT, 'template', 'runbooks', 'design.json'), 'utf8'));
const OLD = { ...RUNBOOK, steps: RUNBOOK.steps.filter(s => s.id !== 'judged' && s.id !== 'final') };
const HOME = join(ROOT, 'template');
const tmp = () => mkdtempSync(join(tmpdir(), 'of-redraw-'));
const SCREENS = ['home', 'list', 'settings'].map(id => ({ id, name: id, what: `shows ${id}`, states: ['full'] }));
const BRIEF = { brief: { rules: ['r.md'], approved: ['the last look'], platform: 'web' }, board: [{ source: 'https://example.com/a', note: 'quiet' }], screens: SCREENS };
const DRAW = { direction: 'quiet', pictures: ['a.png', 'b.png'] };
const PASS = { pass: true, reviewed: ['a.png', 'b.png'] };
const fail = (...faults) => ({ pass: false, reviewed: ['a.png', 'b.png'], faults });
const at = (screen, what) => ({ screen, fault: what });
const line = design => `RESULT: ${JSON.stringify({ status: 'done', result: 'ok', design })}`;
const ASK = `RESULT: ${JSON.stringify({ status: 'blocked', result: 'Which look do you pick?', suggestion: 'Quiet', evidence: ['review passed'], choices: [
  { label: 'Quiet', description: 'A calm board with few lines.', image: 'a.png' }, { label: 'Loud', description: 'A dense board with bold bands.', image: 'b.png' }] })}`;

const kindOf = p => {
  if (/Your task: write the shared style/.test(p)) return 'style';
  const screen = /Your task: draw one screen\.[\s\S]*?Screen: \S+ \((\w+)\)\./.exec(p);
  return screen ? `draw:${screen[1]}` : /index\/design-(\w+)\.md/.exec(p)?.[1];
};

// `reviews` and `finals`: the design of each pass in turn, the last one repeating. `on(kind, prompt)` runs before an answer.
function rig({ reviews = [PASS], finals = [PASS], runbook = RUNBOOK, briefs = [BRIEF], on = () => {} } = {}) {
  const db = open(':memory:'), dir = tmp(), calls = [], n = {};
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look for the board', job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  writeFileSync(join(dir, 'a.png'), 'first picture');
  writeFileSync(join(dir, 'b.png'), 'second picture');
  const next = (list, kind) => list[Math.min(n[kind] = (n[kind] ?? 0) + 1, list.length) - 1];
  const run = async (cmd, args, o) => {
    const kind = kindOf(o.input);
    calls.push({ kind, prompt: o.input });
    await on(kind, o.input);
    if (kind === 'style' || kind.startsWith('draw:')) return 'done';
    if (kind === 'brief') return line(next(briefs, kind));
    if (kind === 'draw') return line(DRAW);
    if (kind === 'review') return line(next(reviews, kind));
    if (kind === 'final') return line(next(finals, kind));
    return ASK;
  };
  const agent = cliAgent({ cmd: 'fake-agent', output: 'text', cwd: dir, home: HOME, run }, { stateDir: tmp() });
  const adapters = { agent, tracker: local({ db }) };
  const once = () => runJob(db, { run: 'D#1', runbook, ticket: db.ticket('D'), adapters, code: builtins(adapters).code });
  const go = async () => { let r; for (let i = 0; i < 12; i++) { r = await once(); if (db.openQuestion('D') || r.state !== 'waiting') break; } return r; };
  const kinds = () => calls.map(c => c.kind);
  // The calls of the drawing of round `round` (1 is the first), the step's own agent left out.
  const helpers = round => {
    let seen = 0, from = 0;
    for (const [i, c] of calls.entries()) if (c.kind === 'draw' && ++seen === round) return calls.slice(from, i).filter(x => x.kind === 'style' || x.kind.startsWith('draw:'));
    else if (c.kind === 'draw') from = i + 1;
    return [];
  };
  const main = round => calls.filter(c => c.kind === 'draw')[round - 1]?.prompt;
  return { db, go, calls, kinds, helpers, main };
}

const EDIT = names => new RegExp(`Edit these screens, which have the faults: ${names}\\. Change no other screen\\.`);

test('a fault of one screen goes to the step agent, which is told that screen alone, and the final pass runs again before the seal', async () => {
  const w = rig({ reviews: [fail(at('list', 'the count is cut')), PASS] });
  await w.go();
  assert.deepEqual(w.helpers(1).map(c => c.kind).sort(), ['draw:home', 'draw:list', 'draw:settings', 'style']);
  assert.deepEqual(w.helpers(2), []);
  assert.match(w.main(2), EDIT('list \\(list\\)'));
  assert.match(w.main(2), /the count is cut/);
  assert.deepEqual(w.kinds().filter(k => ['review', 'final'].includes(k)), ['review', 'review', 'final']);
  assert.equal(w.db.step('D#1', 'design/seal').output.pass, true);
});

test('two faulty screens are both named to the step agent, and no helper starts', async () => {
  const w = rig({ reviews: [fail(at('home', 'no empty state'), at('list', 'the count is cut')), PASS] });
  await w.go();
  assert.deepEqual(w.helpers(2), []);
  assert.match(w.main(2), EDIT('home \\(home\\), list \\(list\\)'));
});

test('the final pass runs after a clean review, its fault goes back to the drawing, and it runs again', async () => {
  const w = rig({ finals: [fail(at('settings', 'another accent colour')), PASS] });
  await w.go();
  assert.deepEqual(w.helpers(2), []);
  assert.match(w.main(2), EDIT('settings \\(settings\\)'));
  assert.deepEqual(w.kinds().filter(k => ['review', 'final'].includes(k)), ['review', 'final', 'review', 'final']);
  assert.match(w.calls.filter(c => c.kind === 'final')[1].prompt, /Earlier rounds named these faults[^\n]*\n- Design review 1[^\n]*settings: another accent colour/);
  assert.ok(w.db.openQuestion('D'));
  assert.match(w.db.openQuestion('D').body.body, /Steps that ran: brief, draw, review \(passed after 2\), final pass, review sealed\. Not run: none\./);
});

test('a brief with no reference board is asked for it in its own step, before anything is drawn', async () => {
  const { board, ...bare } = BRIEF;
  const w = rig({ briefs: [bare, { ...bare, board }] });
  await w.go();
  assert.deepEqual(w.kinds().filter(k => ['draw', 'review', 'final'].includes(k)), ['draw', 'review', 'final']);
  assert.equal(w.kinds().lastIndexOf('brief') < w.kinds().findIndex(k => k === 'style' || k.startsWith('draw')), true);
  assert.ok(w.calls.some(c => c.kind === 'brief' && /Your design brief is not whole: the reference board has no real reference/.test(c.prompt)));
  assert.ok(w.db.openQuestion('D'));
});

test('a final pass that left a picture out looks at it in its own step, and nothing is drawn again', async () => {
  const w = rig({ reviews: [{ ...PASS, reviewed: ['a.png'] }], finals: [{ ...PASS, reviewed: ['a.png'] }, PASS] });
  await w.go();
  assert.deepEqual(w.kinds().filter(k => ['draw', 'review', 'final'].includes(k)), ['draw', 'review', 'final', 'final']);
  assert.match(w.calls.filter(c => c.kind === 'final')[1].prompt, /in no review: b\.png\./);
  assert.ok(w.db.openQuestion('D'));
});

for (const step of ['review', 'final']) {
  test(`a check the ${step} could not run never seals and never goes back to the drawing`, async () => {
    const unrun = { ...PASS, notRun: ['the browser timed out'] };
    const w = rig(step === 'review' ? { reviews: [unrun] } : { finals: [unrun] });
    const r = await w.go();
    assert.notEqual(r.state, 'done');
    assert.ok(!w.db.step('D#1', 'design/seal'));
    assert.equal(w.db.openQuestion('D'), null);
    assert.equal(w.kinds().filter(k => k === 'draw').length, 1);
    assert.equal(w.db.entries('D', 'note').filter(e => e.key.startsWith('design-fail:')).length, 0);
    assert.match(JSON.stringify(w.db.step('D#1', `design/${step}`)), /required check not run: the browser timed out/);
  });
}

for (const step of ['review', 'final']) test(`a ${step} that found a fault sends it to the drawing at once, also with a check not run`, async () => {
  const both = { ...fail(at('settings', 'another accent colour')), notRun: ['contrast, skipped because of the fault'] };
  const w = rig(step === 'review' ? { reviews: [both, PASS] } : { finals: [both, PASS] });
  await w.go();
  assert.deepEqual(w.helpers(2), []);
  assert.match(w.main(2), EDIT('settings \\(settings\\)'));
  assert.ok(w.db.openQuestion('D'));
});

test('the code steps refuse a check that did not run and a missing final pass, with an error that is not sent back', () => {
  const db = open(':memory:'), outputs = { draw: { design: DRAW }, review: { design: PASS } };
  const refused = e => e.final && !e.reask && /required check not run|final pass .* did not run/.test(e.message);
  const lost = { ...outputs, review: { design: PASS, helpers: [{ id: 'check:home', state: 'timed out' }, { id: 'extra', state: 'failed', optional: true }] } };
  assert.throws(() => judgeReview(db, { outputs: lost, ticket: { id: 'D' }, run: 'D#1' }), e => refused(e) && /check:home \(timed out\)/.test(e.message) && !/extra/.test(e.message));
  const seal = o => () => sealReview(db, { outputs: o, ticket: { id: 'D' }, run: 'D#1', runbook: RUNBOOK });
  assert.throws(seal(outputs), refused);
  assert.throws(seal({ ...outputs, final: { design: { ...PASS, notRun: ['no browser'] } } }), refused);
});

test('a run that holds an older copy of the runbook seals on its review', async () => {
  const w = rig({ runbook: OLD });
  await w.go();
  assert.equal(w.db.step('D#1', 'design/seal').output.pass, true);
  assert.ok(!w.kinds().includes('final'));
  assert.ok(w.db.openQuestion('D'));
});

test('a dropped direction draws every screen again under a new idea', async () => {
  const bad = fail(at('list', 'generic'));
  const w = rig({ reviews: [bad, bad, bad, PASS] });
  await w.go();
  assert.deepEqual(w.helpers(3), []);
  const dropped = w.helpers(4);
  assert.deepEqual(dropped.map(c => c.kind).sort(), ['draw:home', 'draw:list', 'draw:settings', 'style']);
  assert.match(dropped.find(c => c.kind === 'style').prompt, /leave that direction and take a new idea/);
  assert.match(dropped.find(c => c.kind === 'style').prompt, /"quiet"/);
  assert.match(w.main(4), /The direction "quiet" is dropped/);
});

test('a fault with no known screen, and later words of the owner, leave the drawing to the step agent', async () => {
  const w = rig({ reviews: [fail(at('list', 'cut'), 'the whole look is flat'), PASS] });
  await w.go();
  assert.deepEqual(w.helpers(2), []);
  assert.match(w.main(2), /the whole look is flat/);
  assert.match(w.main(2), /Not every fault names a screen/);

  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', job: 'design' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  assert.equal(redrawOf(db, 'D#1', 'D'), undefined);
  db.addEntry({ ticket: 'D', kind: 'note', key: 'design-fail:D#1:quiet:1', body: { text: 'x', screens: ['list'] } });
  db.addEntry({ ticket: 'D', kind: 'instruction', key: 'redo:D#1:design/judged:1', body: { text: 'x' } });
  assert.deepEqual(redrawOf(db, 'D#1', 'D').screens, ['list']);
  db.addEntry({ ticket: 'D', kind: 'instruction', key: 'look-change:D:1', body: { text: 'bluer' } });
  assert.equal(redrawOf(db, 'D#1', 'D'), null);
});

// Another machine holds none of the drawing: the step agent brings the old files back itself and edits them, with no helper.
test('on another machine a redraw starts no helper, and the step agent brings the old files back itself', async () => {
  const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  const root = tmp(), origin = join(root, 'origin.git'), repo = join(root, 'repo'), log = join(root, 'log.json'), runner = join(root, 'runner.mjs');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, '.gitignore'), '.report/\n'); sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  writeFileSync(runner, `import { readFileSync, writeFileSync } from 'node:fs';
const a = process.argv.slice(2), i = a.indexOf('--helpers'), prompt = readFileSync(0, 'utf8');
writeFileSync(${JSON.stringify(log)}, JSON.stringify({ fan: i < 0 ? null : JSON.parse(readFileSync(a[i + 1], 'utf8')), prompt }));
process.stdout.write(${JSON.stringify(`${line(DRAW)}\n`)});
`);
  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look', job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  db.kv(`${PLACE}D#1`, 'remote');
  const git = async (cmd, args, o) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...args], { cwd: o?.cwd, encoding: 'utf8', env: { ...process.env, ...o?.env } });
  const agent = cliAgent({ cmd: 'fake-agent', output: 'text', repo, worktrees: join(root, 'wt'), base: 'origin/main', run: git, git,
    closed: async () => true, pushRules: { repo: 'o/r' }, remoteSlots: { cmd: [process.execPath, runner], slots: 1, repos: ['repo'] } });
  const step = RUNBOOK.steps.find(s => s.id === 'draw');
  const go = () => agent.run({ db, run: 'D#1', runbook: RUNBOOK, step, ticket: db.ticket('D'), outputs: { brief: { result: 'r', design: BRIEF } } });
  await go();
  const wt = agent.dir({ run: 'D#1' }), path = await wt;
  const files = { 'shared/style.css': 'a{}', 'home/index.html': 'home old', 'list/index.html': 'list old', 'settings/index.html': 'settings old' };
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(path, '.report/design', name)), { recursive: true });
    writeFileSync(join(path, '.report/design', name), body);
  }
  const faults = [at('home', 'cut'), at('list', 'flat')].map(f => ({ screen: f.screen, text: f.fault }));
  db.addEntry({ ticket: 'D', kind: 'note', key: 'design-fail:D#1:quiet:1', body: { text: 'x', round: 1, direction: 'quiet', faults, screens: ['home', 'list'] } });
  db.addEntry({ ticket: 'D', kind: 'instruction', key: 'redo:D#1:design/judged:1', body: { text: 'x' } });
  await go();
  const got = JSON.parse(readFileSync(log, 'utf8'));
  assert.equal(got.fan, null);
  assert.match(got.prompt, EDIT('home \\(home\\), list \\(list\\)'));

  const far = join(root, 'far');
  sh(root, 'clone', '-q', origin, far);
  for (const c of got.prompt.matchAll(/`(git (?:fetch|restore|archive) [^`]+)`/g)) execFileSync('sh', ['-c', c[1]], { cwd: far });
  const read = name => readFileSync(join(far, '.report/design', name), 'utf8');
  assert.deepEqual(['shared/style.css', 'home/index.html', 'list/index.html', 'settings/index.html'].map(read), ['a{}', 'home old', 'list old', 'settings old']);
});
