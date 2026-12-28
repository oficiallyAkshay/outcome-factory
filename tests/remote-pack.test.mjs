// A step on the other machine (or a Railway cell) gets the rule files its runbook names, filled here at the pinned commits and
// sent with the job. A step whose files cannot be sent is placed on this machine from the start, with no try there first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { open } from '../src/db.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { buildPack, namesPins, folderOf, FILLER_PATH } from '../adapters/agent/pack.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { failedAt, kindOf } from '../adapters/agent/cells.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'of-pack-test-'));
const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });

// An engine home with a pinned folder: a filler that prints the folder it filled, for the repository address it is given.
function home(root, { filler = true } = {}) {
  const h = join(root, 'home'), pack = join(root, 'filled');
  mkdirSync(join(pack, 'sections'), { recursive: true });
  writeFileSync(join(pack, 'build.md'), 'RULE-ONE follow the build rules\n');
  writeFileSync(join(pack, 'sections', 'learning.md'), 'RULE-TWO keep a lesson\n');
  if (filler) {
    mkdirSync(dirname(join(h, 'pins', FILLER_PATH)), { recursive: true });
    writeFileSync(join(h, 'pins', FILLER_PATH), `const a = process.argv.slice(2); console.log('Rule pack demo: ' + ${JSON.stringify(pack)}); console.log('Pack commit: 0000 (filled for ' + a[a.indexOf('--repo') + 1] + ')'); console.log('Screened for a public repository: 2 files'); console.log('Warning: the updater failed, so the pack comes from the last updated commit');`);
  }
  return h;
}

test('the pack: every file of the filled folder comes with its name, and the filler gets the repository address', async () => {
  const root = tmp(), h = home(root);
  const r = await buildPack({ home: h, repoUrl: 'https://example.invalid/team/app.git' });
  assert.equal(r.reason, undefined);
  assert.deepEqual(r.files.map(f => f.name).sort(), ['pack/build.md', 'pack/sections/learning.md']);
  assert.match(r.text, /RULE-ONE/); assert.match(r.text, /RULE-TWO/);
  assert.match(r.text, /do not run the filler/);
});

test('the pack: extra files of the settings go along, and a missing pins folder, a missing file or a size over the limit give a reason', async () => {
  const root = tmp(), h = home(root), skill = join(root, 'skill'); mkdirSync(skill); writeFileSync(join(skill, 'SKILL.md'), 'SKILL-TEXT\n');
  const r = await buildPack({ home: h, repoUrl: 'u', extra: [skill] });
  assert.ok(r.files.some(f => f.name === 'skill/SKILL.md') && /SKILL-TEXT/.test(r.text));
  assert.match((await buildPack({ home: join(root, 'none'), repoUrl: 'u' })).reason, /filler is not in the pins folder/);
  assert.match((await buildPack({ home: h, repoUrl: 'u', extra: [join(root, 'gone')] })).reason, /missing here/);
  assert.match((await buildPack({ home: h, repoUrl: 'u', max: 10 })).reason, /over the 10/);
  assert.match((await buildPack({ home: h, repoUrl: null })).reason, /address is not known/);
  assert.equal(namesPins('run node ~/.outcome-factory/pins/x.mjs'), true);
  assert.equal(namesPins('no pins here'), false);
  // The filler's own output: the folder is on its first line, and a warning may come last.
  assert.equal(folderOf('Rule pack demo: /tmp/x/runbooks\nPack commit: 1 (2026)\nWarning: w'), '/tmp/x/runbooks');
  assert.equal(folderOf('Warning: only a warning'), '');
});

// A job runner that keeps the prompt it was sent.
function world() {
  const root = tmp(), origin = join(root, 'origin.git'), repo = join(root, 'repo'), seen = join(root, 'prompt.txt');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  const runner = join(root, 'runner.mjs');
  writeFileSync(runner, `import { appendFileSync, readFileSync } from 'node:fs';
const [verb] = process.argv.slice(2);
if (verb === 'cancel') process.exit(0);
appendFileSync(${JSON.stringify(seen)}, readFileSync(0, 'utf8') + '\\n---job---\\n');
process.stdout.write('RESULT: {"status":"done","result":"made there","commit":null}\\n');`);
  return { root, repo, runner, jobs: () => (existsSync(seen) ? readFileSync(seen, 'utf8').split('---job---').filter(s => s.trim()) : []) };
}

function rig(w, homeDir) {
  const db = open(':memory:', { now: () => 1e12 });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'Add a file', body: 'Add it' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
  db.kv(`${PLACE}T-1#1`, 'remote');
  const here = [];
  const local = async (cmd, args, o) => {
    if (cmd !== 'git') { here.push(cmd); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
  };
  const idx = join(w.root, 'index.md'); writeFileSync(idx, `Run node ~/.outcome-factory/pins/${FILLER_PATH} and open build.md.\n`);
  const saved = process.env.OF_HOME; process.env.OF_HOME = homeDir;
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', run: local, git: local, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, home: w.root, remoteSlots: { cmd: [process.execPath, w.runner], slots: 1, repos: ['r'] } });
  const done = () => { if (saved === undefined) delete process.env.OF_HOME; else process.env.OF_HOME = saved; };
  return { db, here, done, go: () => agent.run({ db, run: 'T-1#1', step: { id: 's1' }, index: 'index.md', ticket: db.ticket('T-1'), outputs: {} }) };
}

test('a remote step gets every rule file its runbook names, in the job it is sent', async () => {
  const w = world(), r = rig(w, home(w.root));
  try {
    const out = await r.go();
    assert.equal(out.status, 'done');
    assert.deepEqual(r.here, [], 'no agent ran on this machine');
    const jobs = w.jobs();
    assert.equal(jobs.length, 1);
    assert.match(jobs[0], /RULE-ONE/); assert.match(jobs[0], /RULE-TWO/);
    assert.equal(r.db.kv(`${PLACE}T-1#1`), 'remote');
  } finally { r.done(); }
});

test('a step whose files cannot be sent fails on its place and goes to the next one, sending no job there and starting no agent here', async () => {
  for (const place of ['remote', 'burst:svc-1']) {
    const w = world(), r = rig(w, home(w.root, { filler: false }));
    try {
      r.db.kv(`${PLACE}T-1#1`, place);
      await assert.rejects(r.go(), e => e.kind === 'transient' && e.lacks === true && e.retryAt === r.db.now() && /so the run goes to (the other machine|this machine)/.test(e.message));
      assert.deepEqual(w.jobs(), [], 'no job went to the other machine');
      assert.deepEqual(r.here, [], 'no agent started here: the run is placed again first');
      assert.deepEqual(failedAt(r.db, 'T-1#1').map(f => f.at), [kindOf(place)], 'the place it failed on joins its list');
      assert.equal(r.db.kv(`${PLACE}T-1#1`), null, 'the run holds no place away');
      // Placed here, the run goes on and the step runs here, from its saved work.
      const out = await r.go();
      assert.equal(out.status, 'done');
      assert.deepEqual(r.here, ['claude'], 'the agent ran on this machine');
    } finally { r.done(); }
  }
});

test('a run that was never placed away is local as it is: its step starts at once', async () => {
  const w = world(), r = rig(w, home(w.root, { filler: false }));
  try {
    r.db.kvDelete(`${PLACE}T-1#1`);
    assert.equal((await r.go()).status, 'done');
    assert.deepEqual(r.here, ['claude']);
  } finally { r.done(); }
});

test('a filler that fails gives the run a new place in 5 minutes, and only the third failure in a row fails it on the other machine', async () => {
  const w = world(), h = home(w.root), filler = join(h, 'pins', FILLER_PATH), good = readFileSync(filler, 'utf8'), r = rig(w, h);
  try {
    writeFileSync(filler, 'process.exit(1);');
    const soon = e => e.kind === 'transient' && e.remote === true && e.lacks === true && e.retryAt === r.db.now() + 5 * 60_000;
    await assert.rejects(r.go(), soon);
    assert.deepEqual(failedAt(r.db, 'T-1#1'), [], 'it failed nowhere yet');
    assert.equal(r.db.kv(`${PLACE}T-1#1`), null, 'it holds no place while it waits');
    r.db.kv(`${PLACE}T-1#1`, 'remote'); writeFileSync(filler, good);
    assert.equal((await r.go()).status, 'done');
    assert.equal(w.jobs().length, 1, 'the job went to the other machine');
    writeFileSync(filler, 'process.exit(1);');
    for (let i = 0; i < 2; i++) { r.db.kv(`${PLACE}T-1#1`, 'remote'); await assert.rejects(r.go(), soon); }
    r.db.kv(`${PLACE}T-1#1`, 'remote');
    await assert.rejects(r.go(), /so the run goes to this machine/);
    assert.match(failedAt(r.db, 'T-1#1').at(-1).why, /could not be built/);
  } finally { r.done(); }
});
