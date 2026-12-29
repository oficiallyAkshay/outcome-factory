// The checks of a design review start by code (src/design-lanes.mjs, docs/design/parallel-design-runs.md): in the shipped runbook,
// with the real agent adapter, a fake agent command and a stand-in capture.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { createFan, fanFault } from '../cell/receiver/fan.mjs';
import { main } from '../cell/client.mjs';
import { finalPlan, lanesFor } from '../src/design-lanes.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { noHooks } from './fixtures/no-hooks.mjs';
import { fakeCapture, shotOf } from './fixtures/fake-capture.mjs';

noHooks({ before, after });
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNBOOK = JSON.parse(readFileSync(join(ROOT, 'template', 'runbooks', 'design.json'), 'utf8'));
const HOME = join(ROOT, 'template');
const tmp = () => mkdtempSync(join(tmpdir(), 'of-review-fan-'));
const screen = id => ({ id, name: id, what: `shows ${id}`, states: ['full'], kind: 'tool' });
const CHECKS = lanesFor(screen('a')).length;
const briefOf = screens => ({ brief: { rules: ['r.md'], approved: ['the last look'], platform: 'web' }, board: [{ source: 'https://example.com/a', note: 'quiet' }], ...(screens && { screens }) });
const line = design => `RESULT: ${JSON.stringify({ status: 'done', result: 'ok', design })}`;
const DRAW = { direction: 'quiet', pictures: ['a.png'] };
const PASS = { pass: true, reviewed: ['a.png'] };
const page = (dir, id, body) => { mkdirSync(join(dir, '.report/design', id), { recursive: true }); writeFileSync(join(dir, '.report/design', id, 'index.html'), body); };

const kindOf = p => {
  if (/You are one of several checkers/.test(p)) return `check:${/The screen \(data\): \{"id":"(\w+)"/.exec(p)[1]}`;
  if (/You are the judge/.test(p)) return 'judge';
  const drawn = /Your task: (?:draw|mend) one screen\.[\s\S]*?Screen: \S+ \((\w+)\)\./.exec(p);
  return drawn ? `draw:${drawn[1]}` : /Your task: write the shared style/.test(p) ? 'style' : /index\/design-(\w+)\.md/.exec(p)?.[1];
};

// `on(kind, prompt)` may give the answer of a call; `finals` the design of each final pass in turn.
function rig({ screens = [screen('a'), screen('b')], on = () => null, finals = [PASS], capture = fakeCapture } = {}) {
  const db = open(':memory:'), dir = tmp(), calls = [];
  let n = 0;
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look for the board', job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  writeFileSync(join(dir, 'a.png'), 'a picture of the drawing');
  for (const s of screens ?? []) page(dir, s.id, `${s.id} first`);
  const run = async (cmd, args, o) => {
    const kind = kindOf(o.input);
    calls.push({ kind, prompt: o.input });
    const given = await on(kind, o.input, dir);
    if (given) return given;
    if (kind === 'brief') return line(briefOf(screens));
    if (kind === 'draw') return line(DRAW);
    if (kind === 'review') return line(PASS);
    if (kind === 'final') return line(finals[Math.min(n++, finals.length - 1)]);
    if (kind === 'ask') return 'RESULT: {"status":"done","result":"asked"}';
    return 'faults: 0';
  };
  const agent = cliAgent({ cmd: 'fake-agent', output: 'text', cwd: dir, home: HOME, run, capture }, { stateDir: tmp() });
  const adapters = { agent, tracker: local({ db }) };
  const step = (id, outputs) => { const s = RUNBOOK.steps.find(x => x.id === id); return agent.run({ db, run: 'D#1', runbook: RUNBOOK, step: s, index: s.index, ticket: db.ticket('D'), outputs }); };
  // The whole run up to the seal.
  const go = async () => {
    const runbook = { ...RUNBOOK, steps: RUNBOOK.steps.slice(0, RUNBOOK.steps.findIndex(s => s.id === 'seal') + 1) };
    let r;
    for (let i = 0; i < 12; i++) { r = await runJob(db, { run: 'D#1', runbook, ticket: db.ticket('D'), adapters, code: builtins(adapters).code }); if (r.state !== 'waiting') break; }
    return r;
  };
  const of = kind => calls.filter(c => c.kind === kind).length;
  return { db, dir, calls, step, go, of };
}

// Gets past only when `n` calls are inside at the same time.
function barrier(n) {
  let here = [];
  return () => new Promise((done, late) => {
    const t = setTimeout(() => late(new Error('they did not start together')), 5000);
    here.push(() => { clearTimeout(t); done(); });
    if (here.length === n) for (const go of here) go();
  });
}
const outputs = (screens = [screen('a'), screen('b')]) => ({ brief: { result: 'r', design: briefOf(screens) }, draw: { design: DRAW } });

test('the engine starts all checks of a review together, and the skeptic reviews the captured pictures', async () => {
  const meet = barrier(CHECKS);
  const w = rig({ screens: [screen('a')], on: async kind => { if (kind === 'check:a') await meet(); } });
  const out = await w.step('review', outputs([screen('a')]));
  assert.equal(w.of('check:a'), CHECKS);
  assert.equal(w.of('judge'), 1);
  const skeptic = w.calls.at(-1);
  assert.equal(skeptic.kind, 'review');
  assert.match(skeptic.prompt, /You are the skeptic of this review:\nTest again, in the real page/);
  assert.match(skeptic.prompt, /--- judge\nfaults: 0/);
  assert.deepEqual([out.design.reviewed, out.design.captured], [[shotOf('a', 'a first')], [shotOf('a', 'a first')]]);
});

test('the checks of one screen start while another screen is still being drawn', async () => {
  let checked;
  const early = new Promise((done, late) => { const t = setTimeout(() => late(new Error('no early check started')), 5000); checked = () => { clearTimeout(t); done(); }; });
  const w = rig({ on: async kind => {
    if (kind === 'check:a') checked();
    if (kind === 'draw:b') await early;
  } });
  await w.step('draw', outputs());
  assert.equal(w.of('check:a'), CHECKS);
  assert.ok(w.calls.findIndex(c => c.kind === 'check:a') < w.calls.findIndex(c => c.kind === 'draw'));
});

test('the review reads the early checks of unchanged screens, a changed screen is checked again, and the captures are sealed', async () => {
  const mended = { pass: false, faults: [{ screen: 'b', fault: 'the count is cut' }] };
  const w = rig({ finals: [mended, PASS], on: async (kind, prompt, dir) => { if (/Your task: mend one screen/.test(prompt)) page(dir, 'b', 'b mended'); } });
  const r = await w.go();
  assert.equal(r.state, 'done', JSON.stringify(r));
  assert.equal(w.of('review'), 2);
  // a: while drawing, and never again. b: while drawing, and again after it was mended.
  assert.deepEqual([w.of('check:a'), w.of('check:b')], [CHECKS, CHECKS * 2]);
  const seal = w.db.step('D#1', 'design/seal').output;
  assert.deepEqual(seal.names, ['full-390.png']);
  assert.equal(seal.sealed.length, 2);
  assert.ok(!w.db.step('D#1', 'design/review').output.helpers.some(h => h.pictures));
});

for (const [what, options, why] of [
  ['check', { on: async kind => (kind === 'check:a' ? 'not run: no pictures' : null) }, /lane:a:taste \(not run: no pictures\)/],
  ['capture', { capture: async node => (node.optional ? fakeCapture(node, { cwd: tmp() }) : { ok: false, reason: 'no Chrome found' }) }, /capture:a \(no Chrome found\)/],
]) {
  test(`a ${what} that did not run blocks the run and never goes back to the drawing`, async () => {
    const w = rig(options);
    const r = await w.go();
    assert.notEqual(r.state, 'done');
    assert.match(JSON.stringify(w.db.step('D#1', 'design/review')), why);
    assert.equal(w.of('review'), 0);
    assert.equal(w.of('draw'), 1);
    assert.ok(!w.db.step('D#1', 'design/seal'));
    assert.equal(w.db.entries('D', 'note').filter(e => e.key.startsWith('design-fail:')).length, 0);
  });
}

test('a brief that lists no screen keeps the single reviewer, who names the pictures', async () => {
  const w = rig({ screens: null });
  const out = await w.step('review', outputs(null));
  assert.deepEqual(w.calls.map(c => c.kind), ['review']);
  assert.deepEqual(out.design.reviewed, ['a.png']);
  assert.ok(!('captured' in out.design) && !out.helpers);
});

test('the final pass gets the captures of every screen', async () => {
  const w = rig();
  const out = await w.step('final', outputs());
  assert.deepEqual(w.calls.map(c => c.kind), ['final']);
  assert.deepEqual(out.design.reviewed, [shotOf('a', 'a first'), shotOf('b', 'b first')]);
});

test('a service that starts helpers but no captures is refused before anything starts', async t => {
  const file = join(tmp(), 'fan.json'), sent = [];
  writeFileSync(file, JSON.stringify(finalPlan({ screens: [screen('a')] })));
  const server = http.createServer((req, res) => {
    sent.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ cell: 5, fan: true }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  let err = '';
  const code = await main(['run', '--kind', 'judgment', '--repo', 'app', '--branch', 'work', '--host', `http://127.0.0.1:${server.address().port}`, '--helpers', file],
    { env: { CELL_TOKEN: 'token-of-the-test', CELL_STATE_DIR: tmp() }, stdin: async () => 'p', stdout: () => {}, stderr: x => { err += x; }, sleep: async () => {} });
  assert.deepEqual([code, /cannot start helpers yet/.test(err), sent], [2, true, ['/version']]);
});

test('on another machine the drawing is brought in from the run\'s ref before the first capture', async () => {
  const root = tmp(), origin = join(root, 'origin.git'), from = join(root, 'from'), far = join(root, 'far');
  const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, from);
  page(from, 'a', 'the drawn page');
  sh(from, 'add', '-f', '.report'); sh(from, 'commit', '-q', '-m', 'carried'); sh(from, 'push', '-q', 'origin', 'HEAD:refs/of/carried/work');
  sh(root, 'clone', '-q', origin, far);
  const fan = { ...finalPlan({ screens: [screen('a')] }), bring: { at: 'origin', ref: 'refs/of/carried/work', dirs: ['.report/design'] } };
  assert.equal(fanFault(fan), null);
  assert.match(fanFault({ ...fan, bring: { ...fan.bring, ref: 'refs/heads/main' } }), /fan\.bring/);
  const f = createFan({ fan, cwd: far, start: async () => ({ ok: existsSync(join(far, '.report/design/a/index.html')), text: 'seen', reason: 'no page' }) });
  assert.deepEqual([(await f.before()).ok, f.list()[0].state], [true, 'done']);
  const lost = createFan({ fan: { ...fan, bring: { ...fan.bring, ref: 'refs/of/carried/gone' } }, cwd: far, start: async () => ({ ok: true, text: '' }) });
  assert.match((await lost.before()).reason, /could not be brought in/);
});

test('a review sent elsewhere names the drawing to bring in, and takes the captures from the job\'s list', async () => {
  const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  const root = tmp(), origin = join(root, 'origin.git'), repo = join(root, 'repo'), log = join(root, 'log.json'), runner = join(root, 'runner.mjs');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, '.gitignore'), '.report/\n'); sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  const list = [{ id: 'capture:a', state: 'done', ms: 1, pictures: ['.report/design/shots/a-0/full-390.png'] }];
  writeFileSync(runner, `import { readFileSync, writeFileSync } from 'node:fs';
const a = process.argv.slice(2);
writeFileSync(${JSON.stringify(log)}, readFileSync(a[a.indexOf('--helpers') + 1], 'utf8'));
process.stderr.write(${JSON.stringify(`[cell] helpers ${JSON.stringify(list)}\n`)});
process.stdout.write(${JSON.stringify(`${line(PASS)}\n`)});
`);
  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look', job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  db.kv(`${PLACE}D#1`, 'remote');
  const git = async (cmd, args, o) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...args], { cwd: o?.cwd, encoding: 'utf8', env: { ...process.env, ...o?.env } });
  const agent = cliAgent({ cmd: 'fake-agent', output: 'text', repo, worktrees: join(root, 'wt'), base: 'origin/main', run: git, git,
    closed: async () => true, pushRules: { repo: 'o/r' }, remoteSlots: { cmd: [process.execPath, runner], slots: 1, repos: ['repo'] } });
  const step = RUNBOOK.steps.find(s => s.id === 'review');
  const go = () => agent.run({ db, run: 'D#1', runbook: RUNBOOK, step, index: step.index, ticket: db.ticket('D'), outputs: outputs([screen('a')]) });
  await go();
  page(await agent.dir({ run: 'D#1' }), 'a', 'the drawn page');
  const out = await go();
  const sent = JSON.parse(readFileSync(log, 'utf8'));
  assert.equal(fanFault(sent), null);
  assert.match(sent.bring.ref, /^refs\/of\/carried\//);
  assert.deepEqual(sent.bring.dirs, ['.report/design']);
  assert.deepEqual(out.design.reviewed, list[0].pictures);
});
