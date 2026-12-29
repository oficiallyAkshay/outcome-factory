// The engine side of the config repositories (adapters.agent.configRepos, docs/reference/config-repos.md): the design instructions in a
// design step's prompt, --needs design on its job, a place that is behind, the pasted rules a place with its own files does not get,
// and the update before a step this machine starts itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { validate } from '../src/schema.mjs';
import { checkSheet } from '../src/needs.mjs';
import { hashOf, configReady, fromRunner, OTHER, cellName } from '../src/sheets.mjs';
import { CELL } from '../src/burst.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { FILLER_PATH } from '../adapters/agent/pack.mjs';
import { PLACE, DOWN, RECEIVER_DOWN, DIRECT } from '../adapters/agent/remote.mjs';
import { failedAt, failedOn, moveOn, configMoveOn, placesLeft, CONFIG_RETRY_MS } from '../adapters/agent/cells.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'of-config-engine-'));
const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
const NOW = 1e12;
const LIST = [{ address: 'example/rules', needs: ['design'] }, { address: 'example/skillset' }];
const DESIGN = { id: 'design' }, BUILD = { id: 'build' };
const BEHIND = '[cell] the job service answered 503: config-behind: rules is not current (the job service is unreachable)';

// A job runner that keeps each call's arguments and prompt, and refuses while a file holds a line to refuse with.
function world() {
  const root = tmp(), origin = join(root, 'origin.git'), repo = join(root, 'repo'), seen = join(root, 'calls.jsonl'), refuse = join(root, 'refuse.txt');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  const runner = join(root, 'runner.mjs');
  writeFileSync(runner, `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] !== 'run') process.exit(0);
appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ args, prompt: readFileSync(0, 'utf8') }) + '\\n');
if (existsSync(${JSON.stringify(refuse)})) { process.stderr.write(readFileSync(${JSON.stringify(refuse)}, 'utf8') + '\\n'); process.exit(3); }
process.stdout.write('RESULT: {"status":"done","result":"made there","commit":null}\\n');`);
  const home = join(root, 'home'), filled = join(root, 'filled'), filler = join(home, 'pins', FILLER_PATH), flags = join(root, 'flags.txt');
  mkdirSync(filled, { recursive: true }); writeFileSync(join(filled, 'build.md'), 'PASTED-RULE\n');
  mkdirSync(dirname(filler), { recursive: true });
  writeFileSync(filler, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(flags)}, process.argv.slice(2).join(' ')); console.log('Rule pack demo: ' + ${JSON.stringify(filled)});`);
  return { root, repo, home, refuse, flags, runner, calls: () => (existsSync(seen) ? readFileSync(seen, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []) };
}

const HOME_WAS = process.env.OF_HOME;
const restoreHome = () => { if (HOME_WAS === undefined) delete process.env.OF_HOME; else process.env.OF_HOME = HOME_WAS; };

// cfg: more agent settings; place: the run's place mark (null: here); current: what the fake update says of each repository.
function rig(t, { cfg = {}, place = 'remote', rules = 'Do the work.', remote = true, index = 'index.md', current = { rules: true, skillset: true }, onUpdate, w = world() } = {}) {
  const db = open(':memory:', { now: () => NOW });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'Add a file', body: 'Add it' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
  if (place) db.kv(`${PLACE}T-1#1`, place);
  const here = [], updates = [];
  const local = async (cmd, args, o) => {
    if (cmd !== 'git') { here.push(o.input); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
  };
  writeFileSync(join(w.root, index), `${rules}\n`);
  process.env.OF_HOME = w.home;
  t.after(restoreHome);
  const configModule = async () => ({ parseList: list => list, updateAll: async o => { updates.push(o); onUpdate?.(); return { repos: Object.fromEntries(Object.entries(current).map(([k, v]) => [k, { commit: v ? 'a'.repeat(40) : null, current: v, ...(!v && { why: 'no answer' }) }])) }; } });
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', run: local, git: local, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, home: w.root, configModule,
    ...(remote && { remoteSlots: { cmd: [process.execPath, w.runner], slots: 1, repos: ['r'] } }), ...cfg });
  const go = (runbook = BUILD) => agent.run({ db, run: 'T-1#1', runbook, step: { id: 's1' }, index, ticket: db.ticket('T-1'), outputs: {} });
  return { db, w, here, updates, go };
}
const sheet = (db, machine, config) => { const body = { os: 'linux', repos: ['r'], minutes: 60, browser: false, board: false, rewrite: false, vault: false, build: 'abc123', ...(config && { config }) }; db.sheetPut({ machine, hash: hashOf(body), body: JSON.stringify(body), sent: true }); };
const HELD = { rules: { commit: 'a'.repeat(40), current: true }, skillset: { commit: 'b'.repeat(40), current: false } };
const designFile = (text = 'DESIGN-WORDS keep it calm') => { const f = join(tmp(), 'design.md'); writeFileSync(f, `${text}\n`); return f; };

test('the settings take the list and the design instructions file, and refuse an address that is not owner/name', () => {
  const schema = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'schemas', 'config.json'), 'utf8'));
  const agent = schema.properties.adapters.properties.agent;
  assert.deepEqual(validate(agent, { configRepos: LIST, designInstructions: '~/design.md' }), []);
  assert.ok(validate(agent, { configRepos: [{ address: 'rules' }] }).length);
  assert.ok(validate(agent, { configRepos: [{ address: 'example/rules', needs: ['desing'] }] }).length);
});

test('a design step gets the design instructions whole, before the skill line, read again for each step', async t => {
  const file = designFile(), r = rig(t, { place: null, cfg: { designInstructions: file, designSkill: 'taste', promptBudget: 1 } });
  await r.go(DESIGN);
  assert.ok(r.here[0].includes('DESIGN-WORDS keep it calm'));
  assert.ok(r.here[0].indexOf('DESIGN-WORDS') < r.here[0].indexOf('load the skill taste'));
  writeFileSync(file, 'NEWER-WORDS\n');
  await r.go(DESIGN);
  assert.ok(r.here[1].includes('NEWER-WORDS'));
  await r.go(BUILD);
  assert.ok(!r.here[2].includes('NEWER-WORDS'), 'a step that is not design work gets none');
});

test('a design instructions file that cannot be read fails the step with the reason', async t => {
  const r = rig(t, { place: null, cfg: { designInstructions: join(tmp(), 'gone.md') } });
  await assert.rejects(r.go(DESIGN), e => e.kind === 'fatal' && /design instructions file .*gone\.md.*cannot be read/.test(e.message));
  assert.deepEqual(r.here, []);
  assert.equal((await r.go(BUILD)).status, 'done');
});

test('a design step sent away asks for --needs design, only with the list set', async t => {
  for (const [configRepos, runbook, want] of [[LIST, DESIGN, true], [LIST, BUILD, false], [undefined, DESIGN, false], [[], DESIGN, false]]) {
    const r = rig(t, { cfg: { ...(configRepos && { configRepos }) } });
    await r.go(runbook);
    const { args } = r.w.calls()[0];
    assert.equal(args.includes('--needs'), want);
    if (want) assert.equal(args[args.indexOf('--needs') + 1], 'design');
    assert.deepEqual(r.updates, [], 'the place that runs the job updates its own files');
  }
});

test('a place that refuses with config-behind sends this run to the next place and marks no machine', async t => {
  for (const place of ['remote', 'burst:svc-1']) {
    const r = rig(t, { place, cfg: { configRepos: LIST } });
    r.db.kvJson(`${CELL}svc-1`, { id: 'svc-1', state: 'up', url: 'http://127.0.0.1:1', run: 'T-1#1' });
    writeFileSync(r.w.refuse, BEHIND);
    await assert.rejects(r.go(DESIGN), e => e.kind === 'transient' && e.lacks === true && e.retryAt === NOW && /config-behind/.test(e.message) && /so the run goes to/.test(e.message));
    const kind = place === 'remote' ? 'other' : 'cells';
    assert.deepEqual(failedAt(r.db, 'T-1#1').map(f => [f.at, f.config]), [[kind, true]]);
    assert.deepEqual([...failedOn(r.db, 'T-1#1', { slots: 1 })], [kind], 'the words "unreachable" do not make it a launch fault that is tried again there');
    assert.equal(r.db.kv(`${PLACE}T-1#1`), null);
    assert.equal(r.db.kv(DOWN), null, 'the other machine is not held');
    assert.equal(r.db.kvJson(`${CELL}svc-1`).state, 'up', 'the cell is not marked dead');
    assert.deepEqual(r.db.alarms(), []);
  }
});

test('a run that every place refused for config waits and is then placed from the start', t => {
  const r = rig(t, {}), far = { slots: 1 };
  moveOn(r.db, 'T-1#1', 'a real fault', far, { at: 'other' });
  const e = configMoveOn(r.db, 'T-1#1', 'config-behind: rules', far, { at: 'here' });
  assert.equal(e.kind, 'transient');
  assert.equal(e.retryAt, NOW + CONFIG_RETRY_MS);
  assert.deepEqual(failedAt(r.db, 'T-1#1').map(f => f.at), ['other'], 'only the config marks go');
  configMoveOn(r.db, 'T-1#1', 'config-behind: rules', far, { at: 'here' });
  r.db.kvDelete('failedat:T-1#1');
  configMoveOn(r.db, 'T-1#1', 'config-behind: rules', far, { at: 'here' });
  const later = moveOn(r.db, 'T-1#1', 'a real fault', far, { at: 'other' });
  assert.equal(later.kind, 'transient', 'a fault elsewhere with a config mark left is no dead end');
  assert.deepEqual(r.db.alarms(), []);
});

test('the receiver of this machine refusing for config is not marked down: the engine starts the step itself', async t => {
  const w = world(), r = rig(t, { w, place: null, cfg: { configRepos: LIST, remoteSlots: { cmd: [process.execPath, w.runner], slots: 1, repos: ['r'], receiver: { cmd: [process.execPath, w.runner] } } } });
  writeFileSync(w.refuse, BEHIND);
  await assert.rejects(r.go(DESIGN), e => e.kind === 'transient' && e.lacks === true);
  assert.equal(w.calls().length, 1);
  assert.equal(r.db.kv(RECEIVER_DOWN), null);
  assert.ok(r.db.kv(`${DIRECT}T-1#1`));
  assert.deepEqual(r.db.alarms(), []);
  assert.equal((await r.go(DESIGN)).status, 'done');
  assert.equal(r.here.length, 1);
});

test('a place whose own sheet holds every repository gets no pasted rules; any other gets them', async t => {
  const rules = `Run node ~/.outcome-factory/pins/${FILLER_PATH}.`;
  for (const [config, pasted] of [[HELD, false], [{ ...HELD, skillset: { commit: null, current: false } }, true], [{ rules: HELD.rules }, true], [undefined, true]]) {
    const r = rig(t, { rules, cfg: { configRepos: LIST } });
    sheet(r.db, OTHER, config);
    await r.go();
    assert.equal(r.w.calls()[0].prompt.includes('PASTED-RULE'), pasted, JSON.stringify(config));
  }
  const off = rig(t, { rules });
  sheet(off.db, OTHER, HELD);
  await off.go();
  assert.ok(off.w.calls()[0].prompt.includes('PASTED-RULE'), 'with no list set, as before');
});

test('for a cell, the sheet of the cell the step goes to counts', async t => {
  const rules = `Run node ~/.outcome-factory/pins/${FILLER_PATH}.`;
  for (const [own, other, pasted] of [[HELD, undefined, false], [undefined, HELD, true]]) {
    const r = rig(t, { rules, place: 'burst:svc-1', cfg: { configRepos: LIST } });
    r.db.kvJson(`${CELL}svc-1`, { id: 'svc-1', state: 'up', url: 'http://127.0.0.1:1', run: 'T-1#1' });
    sheet(r.db, cellName('svc-1'), own); sheet(r.db, cellName('svc-2'), other);
    await r.go();
    assert.equal(r.w.calls()[0].prompt.includes('PASTED-RULE'), pasted);
  }
});

test('with the cell not known, every cell sheet that counts must hold the files', () => {
  const db = open(':memory:', { now: () => NOW }), names = ['rules', 'skillset'];
  assert.equal(configReady(db, null, names), false, 'no sheet at all');
  sheet(db, cellName('a'), HELD);
  assert.equal(configReady(db, null, names), true);
  sheet(db, cellName('b'));
  assert.equal(configReady(db, null, names), false);
});

test('design instructions that name the pins folder get the pasted rules with --design', async t => {
  const r = rig(t, { cfg: { configRepos: LIST, designInstructions: designFile('Read ~/.outcome-factory/pins/rules/design.md.') } });
  await r.go(DESIGN);
  assert.ok(r.w.calls()[0].prompt.includes('PASTED-RULE'));
  // A design step of another runbook, known by its design index file, gets the flag too.
  const other = rig(t, { index: 'design-draw.md', cfg: { designInstructions: designFile('Read ~/.outcome-factory/pins/rules/design.md.') } });
  await other.go(BUILD);
  assert.match(readFileSync(other.w.flags, 'utf8'), /--design/);
  assert.match(readFileSync(r.w.flags, 'utf8'), /--design/);
});

test('a sheet may carry config, a bad one is refused, and a new commit is a new sheet', () => {
  const base = { os: 'linux', repos: ['r'], minutes: 60, browser: false, board: false, rewrite: false, vault: false, build: 'abc123' };
  assert.ok(checkSheet({ ...base, config: HELD }, { repos: ['r'] }));
  assert.throws(() => checkSheet({ ...base, config: { rules: { commit: 1 } } }, { repos: ['r'] }), /config/);
  assert.deepEqual(fromRunner({ ...base, config: HELD }, OTHER, { repoKeys: ['r'], repoNames: {}, far: { repos: ['r'], timeoutMin: 60 } }).config, HELD);
  assert.notEqual(hashOf({ ...base, config: HELD }), hashOf({ ...base, config: { ...HELD, rules: { commit: 'c'.repeat(40), current: true } } }));
});

test('a step this machine starts itself brings the repositories to main first, from the engine home', async t => {
  const r = rig(t, { place: null, cfg: { configRepos: LIST } });
  await r.go(BUILD);
  assert.equal(r.updates.length, 1);
  assert.equal(r.updates[0].root, join(r.w.home, 'pins'));
  assert.deepEqual(r.updates[0].list, LIST);
  assert.ok(!('skillsDir' in r.updates[0]), 'the personal skills folder is never touched');
  const off = rig(t, { place: null });
  await off.go(BUILD);
  assert.deepEqual(off.updates, []);
});

test('design work on a machine that is behind goes to another place; other steps go on', async t => {
  const r = rig(t, { place: null, cfg: { configRepos: LIST }, current: { rules: false, skillset: true } });
  assert.equal((await r.go(BUILD)).status, 'done');
  await assert.rejects(r.go(DESIGN), e => e.kind === 'transient' && e.lacks === true && e.retryAt === NOW && /not current on rules/.test(e.message));
  assert.deepEqual(failedAt(r.db, 'T-1#1').map(f => f.at), ['here']);
  assert.equal(r.here.length, 1, 'the design step started no agent here');
  const other = rig(t, { place: null, cfg: { configRepos: LIST }, current: { rules: true, skillset: false } });
  assert.equal((await other.go(DESIGN)).status, 'done', 'a repository design does not need holds nothing');
});

test('design work with no other place waits and is tried again', async t => {
  const r = rig(t, { place: null, remote: false, cfg: { configRepos: LIST }, current: {} });
  await assert.rejects(r.go(DESIGN), e => e.kind === 'transient' && e.retryAt === NOW + CONFIG_RETRY_MS);
  assert.deepEqual(failedAt(r.db, 'T-1#1'), []);
  assert.deepEqual(r.here, []);
});

test('the engine gives its agents the code that keeps the repositories', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'engine.mjs'), 'utf8');
  assert.match(src, /configModule: \(\) => import\('\.\.\/cell\/receiver\/config-repos\.mjs'\)/);
});

test('a refused place is offered again once the step it was behind for has ended', async t => {
  const r = rig(t, { cfg: { configRepos: LIST } }), far = { slots: 1 };
  writeFileSync(r.w.refuse, BEHIND);
  await assert.rejects(r.go(DESIGN), e => /so the run goes to/.test(e.message));
  assert.ok(!placesLeft(r.db, 'T-1#1', far).includes('other'));
  assert.equal((await r.go(DESIGN)).status, 'done');
  assert.deepEqual(failedAt(r.db, 'T-1#1'), []);
  assert.ok(placesLeft(r.db, 'T-1#1', far).includes('other'));
});

test('design instructions in a config repository are read after the update, wherever the step runs', async t => {
  for (const place of [null, 'remote']) {
    const w = world(), file = join(w.home, 'pins', 'rules', 'design.md');
    mkdirSync(dirname(file), { recursive: true });
    if (place) writeFileSync(file, 'OLD-WORDS\n');
    const r = rig(t, { w, place, cfg: { configRepos: LIST, designInstructions: file }, onUpdate: () => writeFileSync(file, 'NEW-WORDS\n') });
    await r.go(DESIGN);
    const prompt = place ? w.calls()[0].prompt : r.here[0];
    assert.ok(prompt.includes('NEW-WORDS') && !prompt.includes('OLD-WORDS'));
    assert.equal(r.updates.length, 1, 'one update for the step');
  }
});

test('design instructions of a repository that is behind wait: old words are never sent and a missing file is not fatal', async t => {
  for (const [place, there, list] of [['remote', true, LIST], [null, false, LIST], [null, false, [{ address: 'example/rules' }]]]) {
    const w = world(), file = join(w.home, 'pins', 'rules', 'design.md');
    mkdirSync(dirname(file), { recursive: true });
    if (there) writeFileSync(file, 'OLD-WORDS\n');
    const r = rig(t, { w, place, cfg: { configRepos: list, designInstructions: file }, current: { rules: false } });
    await assert.rejects(r.go(DESIGN), e => e.kind === 'transient' && e.retryAt === NOW + CONFIG_RETRY_MS && /config-behind/.test(e.message));
    assert.deepEqual([w.calls(), r.here, failedAt(r.db, 'T-1#1')], [[], [], []]);
  }
});
