// A whole design run replayed: two failed reviews, then a pass, the final and the question. The shipped runbook, the real agent adapter
// and a fake claude that writes and edits real pages. It takes pictures as the capture command does: the screens and their `from` come
// from the command in its own prompt, and only a screen whose pictures are not current is taken again (cell/receiver/capture.mjs shotsOf).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { shotsOf, sourceOf } from '../cell/receiver/capture.mjs';
import { noHooks } from './fixtures/no-hooks.mjs';

noHooks({ before, after });
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNBOOK = JSON.parse(readFileSync(join(ROOT, 'template', 'runbooks', 'design.json'), 'utf8'));
const IDS = ['main', 'list', 'settings'], DESIGN = '.report/design';
const REQUIREMENT = 'The count is whole on every screen.';
const BRIEF = { brief: { rules: ['r.md'], approved: ['the last look'], platform: 'web' }, board: [{ source: 'https://example.com/a', note: 'quiet' }],
  screens: IDS.map(id => ({ id, name: `The ${id}`, what: `shows ${id}`, states: ['full'] })),
  area: { product: IDS.map(id => ({ id, name: `The ${id}` })), changes: [{ screen: 'main', parts: ['count'] }, { screen: 'list', parts: ['row'] }],
    affects: [{ screen: 'settings', parts: ['row'], because: 'list' }], requirements: [REQUIREMENT] } };
const FAULTS = [{ screen: 'main', fault: 'the count is cut' }, { screen: 'list', fault: 'the row is too tall' }];
const sha = data => createHash('sha256').update(data).digest('hex');
const line = x => `RESULT: ${JSON.stringify({ status: 'done', result: 'ok', ...x })}`;
const fresh = () => mkdtempSync(join(tmpdir(), 'of-design-rounds-'));

function kindOf(p) {
  if (/Your task: write the shared style/.test(p)) return 'style';
  const screen = /Your task: draw one screen\.[\s\S]*?Screen: .+? \((\w+)\)\./.exec(p);
  return screen ? `helper:${screen[1]}` : (/^Go on in this session from where you are, with the step (\w+)\./.exec(p) ?? /index\/design-(\w+)\.md/.exec(p))?.[1] ?? 'refused';
}

// `cutRedraw`: the engine dies in the first try of the first redraw, after the init line, with the page edited and no picture taken.
function rig({ cutRedraw = false } = {}) {
  const db = open(':memory:'), dir = fresh(), stateDir = fresh(), calls = [];
  const root = join(dir, DESIGN), pageFile = id => join(root, id, 'index.html');
  db.upsertTicket({ id: 'D', source: 's', title: 'Pick a look for the board', body: 'Show the count.', job: 'design', intent: 'open' });
  db.startRun({ id: 'D#1', ticket: 'D', job: 'design' });
  const put = (file, data) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, data); };
  const pages = () => Object.fromEntries(IDS.map(id => [id, existsSync(pageFile(id)) ? sha(readFileSync(pageFile(id))) : null]));
  const pictures = () => (existsSync(join(root, 'shots')) ? readdirSync(join(root, 'shots')).sort().flatMap(d => readdirSync(join(root, 'shots', d)).filter(f => f.endsWith('.png')).map(f => `${DESIGN}/shots/${d}/${f}`)) : []);
  const hashes = () => Object.fromEntries(pictures().map(p => [p, sha(readFileSync(join(dir, p)))]));

  // The capture command of the prompt, without a Chrome: a picture's bytes follow the source it shows.
  function takePictures(call) {
    const { screens, widths } = JSON.parse(/^echo '(.+)' \| node "\$OF_CAPTURE"$/m.exec(call.prompt)[1]);
    for (const s of screens) {
      const count = s.states.length * widths.length, old = shotsOf(root, s);
      if (old?.current) { call.reused.push(s.id); call.picturesReused += count; continue; }
      const source = sourceOf(root, s), side = join(root, 'shots', '.side'), hash = createHash('sha256');
      const files = Object.fromEntries(s.states.flatMap(state => widths.map(w => [`${state}-${w}.png`, Buffer.from(`${s.id} ${state} ${w} ${source}`)])));
      files['facts.json'] = Buffer.from(JSON.stringify({ id: s.id, source, faults: [] }));
      for (const name of Object.keys(files).sort()) { put(join(side, name), files[name]); hash.update(`${name}\0${files[name].length}\0`).update(files[name]); }
      if (old) rmSync(old.dir, { recursive: true });
      renameSync(side, join(root, 'shots', `${s.id}-${hash.digest('hex').slice(0, 12)}`));
      call.taken.push(s.id); call.picturesTaken += count;
    }
  }

  let ids = 0, starts = 0, cut = cutRedraw, over = false, died, late, left;
  const failed = () => calls.filter(c => c.kind === 'review').length;
  function work(call) {
    const { kind, prompt } = call;
    if (kind === 'style') { put(join(root, 'shared', 'base.css'), 'body { color: black }'); return 'drawn'; }
    if (kind.startsWith('helper:')) { const id = kind.slice(7); put(pageFile(id), `<link rel="stylesheet" href="../shared/base.css"><h1>${id}</h1>`); return 'drawn'; }
    if (kind === 'brief') return line({ design: BRIEF });
    if (kind === 'draw') {
      call.before = pages();
      // A redraw edits the screens the engine names, and every screen when it names none.
      const named = /^Edit these screens, which have the faults: (.+?\))\. /m.exec(prompt)?.[1];
      if (failed()) for (const id of named ? [...named.matchAll(/\((\w+)\)/g)].map(m => m[1]) : IDS) put(pageFile(id), `<link rel="stylesheet" href="../shared/base.css"><h1>${id}</h1><p>mended after review ${failed()}</p>`);
      call.edited = IDS.filter(id => pages()[id] !== call.before[id]);
      if (cut && failed()) { cut = false; return null; }
      takePictures(call);
      call.hashes = hashes();
      return line({ design: { direction: 'quiet', pictures: pictures() } });
    }
    if (kind === 'review' || kind === 'final') {
      const listed = /Open these pictures:\n((?:\.report\/.+\n?)+)/.exec(prompt)?.[1].trim().split('\n');
      call.opened = listed ?? pictures();
      const fault = kind === 'review' ? FAULTS[failed() - 1] : null;
      return line({ design: { pass: !fault, reviewed: call.opened, checked: [{ requirement: 1, result: 'met' }], ...(fault && { faults: [fault] }) } });
    }
    if (kind === 'ask') {
      const [a, b] = ['main', 'list'].map(id => pictures().find(p => p.includes(`/${id}-`)));
      return `RESULT: ${JSON.stringify({ status: 'blocked', result: 'Which look do you pick?', suggestion: 'Quiet', evidence: ['review passed'], choices: [
        { label: 'Quiet', description: 'A calm board with few lines.', image: a }, { label: 'Loud', description: 'A dense board with bold bands.', image: b }] })}`;
    }
    return line({});
  }
  const run = async (cmd, args, o) => {
    if (over) throw new Error('claude was killed');
    const i = args.indexOf('--resume'), resume = i < 0 ? null : args[i + 1], session = resume ?? `S${++ids}`;
    const call = { kind: kindOf(o.input), resume, session, start: starts, prompt: o.input, taken: [], reused: [], picturesTaken: 0, picturesReused: 0 };
    calls.push(call);
    o.onStdout?.(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model: 'm' })}\n`);
    const result = work(call);
    if (result === null) { died(); return new Promise((_, no) => { late = no; }); }
    return `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 3, session_id: session, usage: {}, result })}\n`;
  };
  // Each start of the engine has an adapter of its own: only the database and the files outlive it.
  const once = () => {
    const adapters = { agent: cliAgent({ cwd: dir, home: join(ROOT, 'template'), run }, { stateDir }), tracker: local({ db }) };
    const code = { ...builtins(adapters).code, 'github.unlanded': () => false, 'tracker.comment': () => null };
    // An engine that dies never hears the end of its agent call: its start is left there, and the next one begins on the same database.
    const job = runJob(db, { run: 'D#1', runbook: RUNBOOK, ticket: db.ticket('D'), adapters, code, shouldStop: () => over });
    return Promise.race([new Promise(gone => { died = () => { left = job; gone(); }; }), job]);
  };
  const go = async () => { while (starts < 12 && !db.openQuestion('D')) { starts++; await once(); } return starts; };
  // The dead start still holds its deadline timer in this process: the test ends it after its last look at the run.
  const end = async () => { over = true; late?.(new Error('claude was killed')); await left?.catch(() => {}); };
  return { db, go, end, calls, of: kind => calls.filter(c => c.kind === kind) };
}

const sum = (list, key) => list.reduce((n, c) => n + c[key], 0);
const isHelper = c => c.kind === 'style' || c.kind.startsWith('helper:');
function tell(t, w, starts) {
  const draws = w.of('draw'), judges = [...w.of('review'), ...w.of('final')];
  t.diagnostic(`engine starts ${starts}; agent calls ${w.calls.length}; working sessions ${new Set(w.calls.filter(c => ['brief', 'draw', 'ask'].includes(c.kind)).map(c => c.session)).size}; judge sessions ${new Set(judges.map(c => c.session)).size}; helper sessions ${w.calls.filter(isHelper).length}`);
  t.diagnostic(`pictures taken ${sum(draws, 'picturesTaken')} (${draws.map(c => c.picturesTaken).join(', ')}); reused ${sum(draws, 'picturesReused')} (${draws.map(c => c.picturesReused).join(', ')}); opened by the judges ${judges.map(c => c.opened.length).join(', ')}`);
}
const oneSession = w => {
  const own = w.calls.filter(c => ['brief', 'draw', 'ask'].includes(c.kind));
  assert.deepEqual([...new Set(own.map(c => c.session))], [w.of('brief')[0].session], 'the brief, every drawing and the ask share one session');
  return own[0].session;
};
const shotsIn = (hashes, id) => Object.entries(hashes).filter(([p]) => p.includes(`/shots/${id}-`));

test('two failed reviews: one working session, and each round edits, photographs and reviews only what the fault touches', async t => {
  const w = rig(), starts = await w.go();
  assert.ok(w.db.openQuestion('D'), JSON.stringify(w.db.runSteps('D#1').at(-1)));
  tell(t, w, starts);
  const work = oneSession(w);
  assert.deepEqual(w.calls.filter(c => !isHelper(c)).map(c => c.kind), ['brief', 'draw', 'review', 'draw', 'review', 'draw', 'review', 'final', 'ask']);

  const judges = [...w.of('review'), ...w.of('final')];
  assert.ok(judges.every(c => c.resume === null));
  assert.equal(new Set([work, ...judges.map(c => c.session)]).size, 5);

  const [first, second, third] = w.of('draw');
  assert.deepEqual(w.calls.filter(isHelper).map(c => c.kind).sort(), ['helper:list', 'helper:main', 'helper:settings', 'style']);
  assert.ok(w.calls.findLastIndex(isHelper) < w.calls.indexOf(first), 'no helper after the first drawing');

  assert.deepEqual([first.taken, first.reused], [IDS, []]);
  assert.deepEqual([second.edited, second.taken, second.reused], [['main'], ['main'], ['list', 'settings']]);
  assert.deepEqual([third.edited, third.taken, third.reused], [['list'], ['list', 'settings'], ['main']]);
  assert.equal(shotsIn(third.hashes, 'main').length, 2);
  assert.deepEqual(shotsIn(third.hashes, 'main'), shotsIn(second.hashes, 'main'));
  for (const id of ['list', 'settings']) assert.deepEqual(shotsIn(second.hashes, id), shotsIn(first.hashes, id));

  const [one, two, three] = w.of('review'), [final] = w.of('final');
  for (const c of [one, final]) {
    assert.match(c.prompt, /Check the whole change area/);
    assert.ok(c.prompt.includes(`Requirements:\n1. ${REQUIREMENT}`));
    assert.doesNotMatch(c.prompt, /Open these pictures:/);
  }
  for (const [c, draw, ids, stand] of [[two, second, ['main'], 4], [three, third, ['list', 'settings'], 2]]) {
    assert.match(c.prompt, /Check only that the named faults are fixed/);
    assert.doesNotMatch(c.prompt, /Check the whole change area|Requirements:\n/);
    assert.deepEqual([...c.opened].sort(), ids.flatMap(id => shotsIn(draw.hashes, id).map(([p]) => p)).sort());
    assert.ok(c.prompt.includes(`These ${stand} pictures did not change since a review covered them.`));
  }

  const seal = w.db.runSteps('D#1').findLast(s => s.id === 'design/seal').output;
  assert.equal(seal.pass, true);
  assert.deepEqual([...seal.sealed].sort(), Object.values(third.hashes).sort());
  assert.equal(seal.sealed.length, 6);
});

test('an engine restart in the middle of a redraw goes on in the same session and takes no picture of an unchanged screen again', async t => {
  const w = rig({ cutRedraw: true });
  t.after(w.end);
  const starts = await w.go();
  assert.ok(w.db.openQuestion('D'), JSON.stringify(w.db.runSteps('D#1').at(-1)));
  tell(t, w, starts);
  oneSession(w);
  const [, cut, again, last, ...more] = w.of('draw');
  assert.deepEqual(more, []);
  assert.deepEqual([cut.edited, cut.taken], [['main'], []]);
  assert.equal(w.calls.indexOf(again), w.calls.indexOf(cut) + 1);
  assert.equal(again.start, cut.start + 1, 'the drawing goes on in the next start of the engine');
  assert.deepEqual([again.edited, again.taken, again.reused], [[], ['main'], ['list', 'settings']]);
  assert.deepEqual([last.edited, last.taken, last.reused], [['list'], ['list', 'settings'], ['main']]);
  assert.equal(w.calls.filter(isHelper).length, 4);
  assert.deepEqual(w.db.entries('D', 'resumed'), []);
});
