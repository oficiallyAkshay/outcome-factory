// The draw step of the design job: the engine starts a helper for the shared style, then one for each screen, together
// (src/design-fan.mjs, docs/design/parallel-design-runs.md), here or with the job on another machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, accessSync, constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { assertValid } from '../src/schema.mjs';
import { planFan, drawNote, screensOf } from '../src/design-fan.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { keepPushFaults } from '../adapters/agent/cells.mjs';
import { hiddenPictures, PLACE } from '../adapters/agent/remote.mjs';
import { carry, chooseCarried } from '../adapters/agent/carried.mjs';
import { noHooks } from './fixtures/no-hooks.mjs';
import { before, after } from 'node:test';

noHooks({ before, after });
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNBOOK = JSON.parse(readFileSync(join(ROOT, 'template', 'runbooks', 'design.json'), 'utf8'));
const DRAW = RUNBOOK.steps.find(s => s.id === 'draw');
const tmp = () => mkdtempSync(join(tmpdir(), 'of-fan-'));
const screen = (id, name = id) => ({ id, name, what: `shows ${name}`, states: ['full', 'empty'] });
const outputs = (screens = [screen('home', 'Home'), screen('list', 'List'), screen('set', 'Settings')]) => ({ brief: { result: 'a quiet board', design: { brief: { rules: ['r.md'] }, screens } } });
const CAPTURE = join(ROOT, 'cell', 'receiver', 'capture.mjs');
const commandOf = (...ids) => `echo '{"root":".report/design","screens":[${ids.map(id => `{"id":"${id}","states":["full","empty"]}`).join(',')}],"widths":[390,1500]}' | node "$OF_CAPTURE"`;
const DONE = 'RESULT: {"status":"done","result":"drew it","design":{"direction":"quiet","pictures":["a.png"]}}';

test('planFan gives the style helper and one helper for each screen, each in its own folder', () => {
  const { nodes } = planFan('design.draw', { outputs: outputs() });
  assert.deepEqual(nodes.map(n => [n.id, n.after, n.keeps, n.model, n.minutes]), [
    ['style', [], ['.report/design/shared'], 'sonnet', 10],
    ['draw:home', ['style'], ['.report/design/home'], 'sonnet', 20],
    ['draw:list', ['style'], ['.report/design/list'], 'sonnet', 20],
    ['draw:set', ['style'], ['.report/design/set'], 'sonnet', 20],
  ]);
  assert.match(nodes[1].task, /Screen: Home \(home\)/);
  assert.match(nodes[1].task, /these screens now: List, Settings/);
  assert.match(nodes[1].task, /"result":"a quiet board"/);
});

test('no screen list needs no helpers, a bad or repeated id is dropped, and an unknown plan is an error', () => {
  assert.equal(planFan('design.draw', { outputs: {} }), null);
  const bad = [screen('home'), screen('Home'), screen('../x'), screen('shared'), screen('home'), { id: 'nameless' }, screen('list')];
  assert.deepEqual(screensOf(outputs(bad)).map(s => s.id), ['home', 'list']);
  assert.equal(screensOf(outputs(Array.from({ length: 50 }, (_, i) => screen(`s${i}`)))).length, 40);
  assert.throws(() => planFan('design.nothing', { outputs: {} }), /unknown helper plan: design\.nothing/);
});

test('one screen has one helper, no style helper, and the capture takes its pictures', () => {
  const { nodes } = planFan('design.draw', { outputs: outputs([screen('main')]) });
  assert.deepEqual(nodes.map(n => [n.id, n.after]), [['draw:main', []]]);
  assert.doesNotMatch(nodes[0].task, /Other helpers|shared/);
  assert.match(drawNote({ outputs: outputs([screen('main')]), helpers: true }), /OF_CAPTURE/);
  // A failed review of it is mended by the session that drew it.
  assert.equal(planFan('design.draw', { outputs: outputs([screen('main')]), sentBack: { round: 1, direction: 'quiet', faults: [{ screen: 'main', text: 'cut' }], screens: ['main'] } }), null);
});

test('the shipped design runbook starts the draw step with its helpers, and goes on in the session of the brief', () => {
  assert.equal(DRAW.fan, 'design.draw');
  assert.equal(DRAW.session, 'brief');
  assertValid('runbook', RUNBOOK);
});

const faults = [{ screen: 'list', text: 'cut' }];
const back = { round: 1, direction: 'quiet', faults, screens: ['list'] };
const dropped = { ...back, round: 3, drop: true };
// Home and Settings change; List only shows what Home holds.
const affected = () => {
  const out = outputs();
  out.brief.design.area = { product: [{ id: 'home' }], changes: [{ screen: 'home' }, { screen: 'set' }], affects: [{ screen: 'list', because: 'home' }], requirements: ['quiet'] };
  return out;
};

test('helpers draw only the first drawing and a dropped direction; any other redraw is the step agent alone', () => {
  assert.deepEqual(Object.keys(planFan('design.draw', { outputs: outputs() })), ['nodes']);
  assert.equal(planFan('design.draw', { outputs: outputs(), sentBack: back }), null);
  assert.equal(planFan('design.draw', { outputs: outputs(), sentBack: { ...back, screens: ['home', 'list'] } }), null);
  assert.equal(planFan('design.draw', { outputs: outputs(), sentBack: null }), null);
  const drop = planFan('design.draw', { outputs: outputs(), sentBack: dropped });
  assert.deepEqual(drop.nodes.map(n => n.id), ['style', 'draw:home', 'draw:list', 'draw:set']);
  assert.deepEqual([drop.skip, drop.note], [['.report/design'], undefined]);
});

test('the drawing helpers take no pictures; the step agent takes all of them with one capture command', () => {
  for (const sentBack of [undefined, dropped]) {
    for (const node of planFan('design.draw', { outputs: outputs(), sentBack }).nodes.filter(n => n.id.startsWith('draw:'))) {
      assert.match(node.task, /Take no pictures and write no picture script/);
      assert.match(node.task, /\?state=<name>[^\n]*full, empty\./);
      assert.doesNotMatch(node.task, /OF_CAPTURE/);
    }
  }
  for (const sentBack of [undefined, null, back, dropped]) {
    for (const helpers of [true, false]) {
      const note = drawNote({ outputs: outputs(), sentBack, helpers });
      assert.ok(note.includes(`\n${commandOf('home', 'list', 'set')}\n`));
      assert.match(note, /retakes only the pictures of a screen whose page or style changed[^\n]*as reused\. Name every picture it printed in `pictures`/);
      assert.match(note, /Only when the command cannot run at all/);
      assert.equal(/elpers drew/.test(note), helpers);
    }
  }
  assert.match(drawNote({ outputs: outputs(), sentBack: dropped, helpers: true }), /^The direction "quiet" is dropped\. Helpers drew every screen again/);
  assert.equal(drawNote({ outputs: {}, sentBack: back }), '');
  assert.equal(drawNote({ outputs: outputs([]) }), '');
  assert.match(drawNote({ outputs: outputs([screen('home')]) }), /OF_CAPTURE/);
});

test('a redraw names the faulty screens and those their change can affect, and the capture knows where each comes from', () => {
  const note = drawNote({ outputs: affected(), sentBack: { ...back, screens: ['home'] } });
  assert.match(note, /in place\. Do not read the ticket again and do not draw a screen anew\./);
  assert.match(note, /Edit these screens, which have the faults: Home \(home\)\. Their change can affect these screens: List \(list\)\. Look at them, and edit them only when a fix forces it\. Change no other screen\./);
  assert.doesNotMatch(note, /Settings \(set\)|disagree/);
  assert.match(note, /\{"id":"list","states":\["full","empty"\],"from":\["home"\]\}/);
  assert.doesNotMatch(drawNote({ outputs: affected(), sentBack: back }), /can affect/);
  const two = drawNote({ outputs: outputs(), sentBack: { ...back, screens: ['home', 'list'] } });
  assert.match(two, /have the faults: Home \(home\), List \(list\)\. Change no other screen\./);
  const unnamed = drawNote({ outputs: outputs(), sentBack: { round: 1, direction: 'quiet', faults: [{ text: 'flat' }] } });
  assert.match(unnamed, /Not every fault names a screen: fix each fault where you see it/);
  const owner = drawNote({ outputs: outputs(), sentBack: null });
  assert.match(owner, /owner's words sent the drawing back[^\n]*in place[^\n]*Change what those words name/);
});

test('the step agent gets the path of the capture', async () => {
  const db = open(':memory:'), envs = [];
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look', job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  const agent = cliAgent({ cmd: 'fake-agent', output: 'text', cwd: tmp(), run: async (cmd, args, o) => { envs.push(o.env); return DONE; } }, { stateDir: tmp() });
  await agent.run({ db, run: 'D#1', runbook: RUNBOOK, step: DRAW, ticket: db.ticket('D'), outputs: outputs() });
  assert.equal(envs.at(-1).OF_CAPTURE, CAPTURE);
  accessSync(CAPTURE, constants.R_OK);
});

// A run of the draw step with a fake agent command. `answer(prompt)` gives each call's output.
function rig(answer) {
  const db = open(':memory:'), calls = [], stateDir = tmp();
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look for the board', job: 'design', intent: 'open', body: 'A calm board.' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  const agent = cliAgent({ cmd: 'fake-agent', output: 'text', cwd: tmp(), run: async (cmd, args, o) => { calls.push(o.input); return answer(o.input); } }, { stateDir });
  const go = () => agent.run({ db, run: 'D#1', runbook: RUNBOOK, step: DRAW, ticket: db.ticket('D'), outputs: outputs() });
  return { db, calls, go };
}
const kindOfCall = p => /Your task: write the shared style/.test(p) ? 'style' : /Screen: (\w+)/.exec(p)?.[1] ?? 'main';

test('the screen helpers start together, the step reads their answers and names them in its output', async () => {
  let waiting = [];
  const { calls, go } = rig(async p => {
    const kind = kindOfCall(p);
    if (kind === 'main') return DONE;
    // Only helpers that run at the same time get past this.
    if (kind !== 'style') await new Promise((done, fail) => {
      const late = setTimeout(() => fail(new Error('the screen helpers did not start together')), 5000);
      waiting.push(() => { clearTimeout(late); done(); });
      if (waiting.length === 3) for (const go_ of waiting) go_();
    });
    return `answer of ${kind}`;
  });
  const out = await go();
  assert.deepEqual(calls.map(kindOfCall).filter(k => k !== 'main').sort(), ['Home', 'List', 'Settings', 'style']);
  const main = calls.at(-1);
  assert.equal(kindOfCall(main), 'main');
  for (const k of ['style', 'Home', 'List', 'Settings']) assert.match(main, new RegExp(`answer of ${k}`));
  for (const p of calls.slice(0, -1)) {
    assert.match(p, /one of several helpers of ticket D\./);
    assert.match(p, /A calm board\./);
    assert.doesNotMatch(p, /RESULT:/);
  }
  assert.match(calls.find(p => kindOfCall(p) === 'Home'), /answer of style/);
  assert.deepEqual(out.helpers.map(h => [h.id, h.state]), [['style', 'done'], ['draw:home', 'done'], ['draw:list', 'done'], ['draw:set', 'done']]);
});

test('a second try of the step after its own agent failed does not start finished helpers again', async () => {
  let fail = true;
  const { calls, go } = rig(async p => kindOfCall(p) !== 'main' ? 'ok' : fail ? 'RESULT: {"status":"failed","result":"no"}' : DONE);
  await assert.rejects(go(), /agent failed/);
  const first = calls.length;
  fail = false;
  const out = await go();
  assert.equal(calls.length, first + 1);
  assert.deepEqual([...new Set(out.helpers.map(h => h.state))], ['kept']);
});

test('only the helper whose file the push check refused draws again, and it is told what was refused', async () => {
  const { db, calls, go } = rig(async p => kindOfCall(p) !== 'main' ? 'ok' : DONE);
  await go();
  const first = calls.length;
  keepPushFaults(db, 'D', 'push refused: at private-word history:0123abcd:.report/design/list/index.html:40');
  const out = await go();
  const again = calls.slice(first).filter(p => kindOfCall(p) !== 'main');
  assert.deepEqual(again.map(kindOfCall), ['List']);
  assert.match(again[0], /design\/list\/index\.html:40/);
  assert.deepEqual(out.helpers.map(h => [h.id, h.state]), [['style', 'kept'], ['draw:home', 'kept'], ['draw:list', 'done'], ['draw:set', 'kept']]);
  // The next refusal names another file: the list's first, refused drawing does not come back.
  keepPushFaults(db, 'D', 'push refused: private-path history:4567abcd:(file name)');
  const next = calls.length;
  await go();
  assert.deepEqual(calls.slice(next).map(kindOfCall), ['main']);
  assert.match(calls.at(-1), /ok/);
  assert.match(calls.at(-1), /A "private-path" is a path of a home folder[^\n]*grep -rnE/, 'the step agent is told how to find a path the check does not name');
  assert.doesNotMatch(calls[first], /home folder of a real machine/, 'a private word is no path');
  // The same line refused again: its second drawing is no use either.
  keepPushFaults(db, 'D', 'push refused: at private-word history:89abcdef:.report/design/list/index.html:40');
  const last = calls.length;
  await go();
  assert.deepEqual(calls.slice(last).map(kindOfCall), ['List', 'main']);
  assert.match(calls[last], /refused 2 times/);
});

test('a helper that fails twice fails the step with its name, and the step agent never starts', async () => {
  const { calls, go } = rig(async p => { if (kindOfCall(p) === 'List') throw new Error('it broke'); return kindOfCall(p) === 'main' ? DONE : 'ok'; });
  await assert.rejects(go(), e => e.kind === 'transient' && /draw:list \(it broke\)/.test(e.message));
  assert.equal(calls.filter(p => kindOfCall(p) === 'List').length, 2);
  assert.ok(!calls.some(p => kindOfCall(p) === 'main'));
});

test('a drawing its review sent back is mended by the step agent alone', async () => {
  const { db, calls, go } = rig(async () => DONE);
  db.addEntry({ ticket: 'D', kind: 'note', key: 'design-fail:D#1:quiet:1', body: { text: 'a fault' } });
  await go();
  assert.deepEqual(calls.map(kindOfCall), ['main']);
});

const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
function clone() {
  const root = tmp(), origin = join(root, 'origin.git'), dir = join(root, 'repo');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, dir);
  writeFileSync(join(dir, '.gitignore'), '.report/\n'); sh(dir, 'add', '.'); sh(dir, 'commit', '-q', '-m', 'first'); sh(dir, 'push', '-q', 'origin', 'HEAD:main');
  return { root, origin, dir };
}

test('every helper gets the design instructions, as the step agent does', async () => {
  const { root, dir } = clone(), file = join(root, 'design.md'), calls = [];
  writeFileSync(file, 'READ-THE-RULES-FIRST\n');
  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look', job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  const agent = cliAgent({ cmd: 'fake-agent', output: 'text', cwd: dir, stateDir: join(root, 'state'), designInstructions: file, run: async (cmd, args, o) => { calls.push(o.input); return kindOfCall(o.input) === 'main' ? DONE : 'ok'; } });
  await agent.run({ db, run: 'D#1', runbook: RUNBOOK, step: DRAW, ticket: db.ticket('D'), outputs: outputs() });
  assert.ok(calls.length > 3);
  for (const p of calls) assert.match(p, /READ-THE-RULES-FIRST/);
});

test('a step sent elsewhere passes its helpers in a file and returns the list the job says', async () => {
  const { root, dir } = clone(), log = join(root, 'log.json'), runner = join(root, 'runner.mjs');
  writeFileSync(runner, `import { readFileSync, writeFileSync, statSync } from 'node:fs';
const a = process.argv.slice(2), file = a[a.indexOf('--helpers') + 1], prompt = readFileSync(0, 'utf8');
writeFileSync(${JSON.stringify(log)}, JSON.stringify({ fan: JSON.parse(readFileSync(file, 'utf8')), mode: statSync(file).mode & 0o777, prompt }));
process.stderr.write('[cell] helpers [{"id":"style","state":"done","ms":5}]\\n');
process.stdout.write(${JSON.stringify(`${DONE}\n`)});
`);
  const db = open(':memory:');
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look', job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  db.kv(`${PLACE}D#1`, 'remote');
  const git = async (cmd, args, o) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...args], { cwd: o?.cwd, encoding: 'utf8' });
  const agent = cliAgent({ cmd: 'fake-agent', output: 'text', repo: dir, worktrees: join(root, 'wt'), base: 'origin/main', run: git, git, remoteSlots: { cmd: [process.execPath, runner], slots: 1, repos: ['repo'] } });
  const out = await agent.run({ db, run: 'D#1', runbook: RUNBOOK, step: DRAW, ticket: db.ticket('D'), outputs: outputs() });
  const got = JSON.parse(readFileSync(log, 'utf8'));
  assert.equal(got.mode, 0o600);
  assert.deepEqual(got.fan.nodes.map(n => n.id), ['style', 'draw:home', 'draw:list', 'draw:set']);
  assert.equal(got.fan.scope, 'D#1');
  assert.match(got.fan.nodes[0].prompt, /one of several helpers[\s\S]*write the shared style/);
  assert.match(got.prompt, /brings the folder \.report\/design back by itself/);
  assert.doesNotMatch(got.prompt, /Pictures and reports:/);
  assert.deepEqual(out.helpers, [{ id: 'style', state: 'done', ms: 5 }]);
  // A redraw has no helpers, and its agent reads the same words: the machine brings the pictures back.
  writeFileSync(runner, `import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), prompt: readFileSync(0, 'utf8') }));
process.stdout.write(${JSON.stringify(`${DONE}\n`)});
`);
  db.addEntry({ ticket: 'D', kind: 'note', key: 'design-fail:D#1:quiet:1', body: { text: 'x', direction: 'quiet', round: 1, faults: [{ screen: 'list', text: 'cut' }], screens: ['list'] } });
  await agent.run({ db, run: 'D#1', runbook: RUNBOOK, step: DRAW, ticket: db.ticket('D'), outputs: outputs() });
  const redraw = JSON.parse(readFileSync(log, 'utf8'));
  assert.ok(!redraw.args.includes('--helpers'));
  assert.match(redraw.prompt, /brings the folder \.report\/design back by itself/);
  assert.doesNotMatch(redraw.prompt, /Pictures and reports:/);
});


test('the whole drawing goes to the next step: its stylesheet too, screened, and every screen folder', async () => {
  const { origin, dir } = clone();
  for (const [name, body] of [['shared/style.css', 'a{}'], ['option-1/index.html', 'x'], ['option-2/index.html', 'y']]) {
    mkdirSync(dirname(join(dir, '.report/design', name)), { recursive: true });
    writeFileSync(join(dir, '.report/design', name), body);
  }
  const git = async a => sh(dir, ...a);
  const paths = await hiddenPictures(git, dir);
  assert.ok(paths.includes('.report/design/shared/style.css'));
  assert.deepEqual(chooseCarried({ paths, dir }).left, [], 'a screen id that ends in a number is no old round');
  writeFileSync(join(dir, '.report/design/shared/style.css'), `/* ghp_${'a1'.repeat(12)} */`);
  const r = await carry({ git, push: async a => sh(dir, 'push', ...a), dir, ref: 'refs/of/carried/b', paths, words: async () => ['aaaa'] });
  assert.match(r.reason, /outbound screen stopped \.report\/design\/shared\/style\.css/);
  assert.equal(sh(origin, 'for-each-ref', 'refs/of').trim(), '');
});

test('a redesign of a screen that exists starts from its saved page and may change its layout; any other change keeps it', () => {
  const o = outputs([screen('main')]);
  Object.assign(o.brief.design, { path: 'change', today: [{ screen: 'main', page: '.report/design/today/main/index.html' }] });
  const words = redesign => [planFan('design.draw', { outputs: o, redesign }).nodes[0].task, drawNote({ outputs: o, redesign })];
  const [task, note] = words(true);
  assert.match(task, /Copy it to \.report\/design\/main\/index\.html as your start\. This ticket is a redesign/);
  assert.doesNotMatch(task, /change only what the ticket names\. Everything else stays/);
  assert.match(note, /^This ticket is a redesign/);
  for (const w of words(false)) assert.doesNotMatch(w, /is a redesign/);
});
