// A step placed on another machine carries the saved work of a stopped run: the saved commits are folded away before the push (and
// read by the outbound screen first), the kept text notes go in the prompt, and what cannot travel moves the run to the next place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { cliAgent, wordPatterns } from '../adapters/agent/cli.mjs';
import { worktrees } from '../adapters/agent/worktree.mjs';
import { BOARD_WIP } from '../adapters/agent/save-work.mjs';
import { keptNotes, UNPACK } from '../adapters/agent/notes.mjs';
import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { foldSaved } from '../adapters/agent/fold-saved.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { failedAt } from '../adapters/agent/cells.mjs';

for (const k of Object.keys(process.env)) if (k.startsWith('GIT_CONFIG_')) delete process.env[k];
const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });

function world(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'of-fold-')), origin = join(root, 'origin.git'), repo = join(root, 'repo'), seen = join(root, 'prompt.txt');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  const runner = join(root, 'runner.mjs');
  writeFileSync(runner, `import { appendFileSync, readFileSync } from 'node:fs';
if (process.argv[2] === 'cancel') process.exit(0);
appendFileSync(${JSON.stringify(seen)}, readFileSync(0, 'utf8') + '\\n---job---\\n');
process.stdout.write('RESULT: {"status":"done","result":"made there","commit":null}\\n');`);
  const db = open(':memory:', { now: () => 1e12 });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'Add the work file', body: 'Add it' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
  db.kv(`${PLACE}T-1#1`, 'remote');
  const w = { root, origin, repo, db, jobs: () => (existsSync(seen) ? readFileSync(seen, 'utf8').split('---job---').filter(s => s.trim()) : []), here: [], extra };
  return w;
}
// The stop of an earlier run through the real save, and the entry the controller writes. The save here runs with no push of the
// head (a remote of another name): the push of a save is tested in worktree-save.test.mjs.
async function stop(w, files) {
  const wt = worktrees({ repo: w.repo, dir: join(w.root, 'wt'), base: 'origin/main', remote: 'nowhere' });
  const path = await wt.open('T-1#0', 'T-1');
  for (const [f, text] of Object.entries(files)) { mkdirSync(join(path, f, '..'), { recursive: true }); writeFileSync(join(path, f), text); }
  const saved = await wt.close('T-1#0', { ticket: 'T-1' });
  w.db.addEntry({ ticket: 'T-1', kind: 'saved', key: 'saved:T-1#0:1', body: { run: 'T-1#0', cause: 'withdrawn:order', head: saved.head, files: saved.files, leftOut: saved.leftOut, kept: saved.kept, commits: saved.commits } });
  return saved;
}
function go(w, cfg = {}) {
  const local = async (cmd, args, o) => {
    if (cmd !== 'git') { w.here.push(cmd); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
  };
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', run: local, git: local, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, home: w.root, remoteSlots: { cmd: [process.execPath, join(w.root, 'runner.mjs')], slots: 1, repos: ['r'] }, ...cfg });
  return agent.run({ db: w.db, run: 'T-1#1', step: { id: 's1' }, ticket: w.db.ticket('T-1'), outputs: {} });
}
const onOrigin = (w, ...a) => execFileSync('git', ['--git-dir', w.origin, ...a], { encoding: 'utf8' });
const branchSubjects = w => onOrigin(w, 'log', '--format=%s', 'main..of/b-cd4a8a25abc2').split('\n').filter(Boolean);

test('a run stopped with edits goes to another machine: no WIP commit is pushed, the files are, the notes ride in the prompt', async () => {
  const w = world();
  await stop(w, { 'work.txt': 'the work\n', '.proof/notes.md': 'NOTE-TEXT the plan so far\n' });
  assert.ok(onOrigin(w, 'branch', '--list', 'of/b-cd4a8a25abc2').trim() === '', 'the saved commit is not on the remote yet');
  const out = await go(w);
  assert.equal(out.status, 'done');
  assert.deepEqual(w.here, [], 'no agent ran on this machine');
  assert.equal(w.jobs().length, 1);
  assert.match(w.jobs()[0], /NOTE-TEXT the plan so far/);
  assert.match(w.jobs()[0], /\.proof\/notes\.md/);
  assert.deepEqual(branchSubjects(w), ['Add the work file'], 'one commit, the ticket title as its message');
  assert.equal(onOrigin(w, 'show', 'of/b-cd4a8a25abc2:work.txt'), 'the work\n');
  assert.equal(onOrigin(w, 'log', '--format=%s', 'main..of/b-cd4a8a25abc2').includes('WIP:'), false);
  const saved = w.db.entries('T-1', 'saved')[0].body, tip = onOrigin(w, 'rev-parse', 'of/b-cd4a8a25abc2').trim();
  assert.equal(saved.head, tip, 'the entry names the commit that stands for the saved one');
  assert.deepEqual(saved.commits, [tip]);
  assert.equal(w.db.entries('T-1', 'resumed').at(-1).body.notes, 'in prompt');
  assert.equal(w.db.kv(`${PLACE}T-1#1`), 'remote');
});

test('a saved commit the outbound screen stops pushes nothing, and the run goes to the next place: this machine', async () => {
  const w = world();
  await stop(w, { 'work.txt': 'has a word the screen holds: bluefalcon\n' });
  const words = async () => [/bluefalcon/i];
  await assert.rejects(go(w, { words }), e => e.lacks === true && /so the run goes to this machine/.test(e.message));
  assert.deepEqual(w.here, [], 'no agent started here before the local slot is asked for');
  const out = await go(w, { words });
  assert.equal(out.status, 'done');
  assert.deepEqual(w.jobs(), [], 'no job went to the other machine');
  assert.deepEqual(w.here, ['claude']);
  assert.equal(onOrigin(w, 'branch', '--list', 'of/b-cd4a8a25abc2').trim(), '', 'nothing was pushed');
  assert.deepEqual(failedAt(w.db, 'T-1#1').map(f => f.at), ['other']);
  const why = w.db.entries('T-1', 'note').map(e => e.body.text).join('\n');
  assert.match(why, /outbound screen stopped the saved work/);
  assert.equal(w.db.entries('T-1', 'saved')[0].body.folded, undefined, 'the entry is as it was');
});

test('private words given as text (the engine hands them over so) screen the saved commits instead of failing the fold', async () => {
  const w = world();
  await stop(w, { 'work.txt': 'has a word the screen holds: bluefalcon\n' });
  const words = async () => ['bluefalcon'];
  await assert.rejects(go(w, { words }), e => e.lacks === true && /so the run goes to this machine/.test(e.message));
  assert.equal(onOrigin(w, 'branch', '--list', 'of/b-cd4a8a25abc2').trim(), '', 'nothing was pushed');
  const why = w.db.entries('T-1', 'note').map(e => e.body.text).join('\n');
  assert.match(why, /outbound screen stopped the saved work/);
  assert.doesNotMatch(why, /could not be folded|is not a function/);
});

test('a clean saved commit folds and goes to the other machine when the private words are text', async () => {
  const w = world();
  await stop(w, { 'work.txt': 'the work\n' });
  const out = await go(w, { words: async () => ['bluefalcon'] });
  assert.equal(out.status, 'done');
  assert.deepEqual(branchSubjects(w), ['Add the work file']);
});

test('wordPatterns reads texts and keeps regular expressions', () => {
  const [a, b] = wordPatterns(['plum\\d', /fig/i]);
  assert.ok(a.test('PLUM7') && b.test('FIG') && wordPatterns(undefined).length === 0);
});

test('a kept picture goes nowhere, the step still goes to the other machine, and the brief names the picture', async () => {
  const w = world();
  await stop(w, { 'work.txt': 'the work\n', '.proof/shot.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]) });
  const out = await go(w);
  assert.equal(out.status, 'done');
  assert.deepEqual(w.here, [], 'no agent ran on this machine');
  assert.equal(w.jobs().length, 1);
  assert.match(w.jobs()[0], /- \.proof\/shot\.png \(it is not text\)/);
  assert.equal(w.db.kv(`${PLACE}T-1#1`), 'remote');
  assert.equal(w.db.entries('T-1', 'resumed').at(-1).body.notes, 'in prompt');
});

test('a picture, a cache file and notes over the limit are left behind with a line each, and none ties the step to this machine', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-notes-')), kept = join(root, 'k');
  mkdirSync(join(kept, '.proof'), { recursive: true }); mkdirSync(join(kept, '.cache'), { recursive: true });
  writeFileSync(join(kept, '.proof/big.md'), randomBytes(1500).toString('base64')); writeFileSync(join(kept, '.proof/small.md'), 'SMALL\n');
  writeFileSync(join(kept, '.proof/shot.png'), Buffer.from([0x89, 0x50, 0, 1])); writeFileSync(join(kept, '.cache/answer.json'), '{}');
  const file = (path, where = 'kept') => ({ path, where });
  const r = keptNotes({ saved: { kept, files: ['.proof/small.md', '.proof/big.md', '.proof/shot.png', '.cache/answer.json', '.proof/gone.md'].map(f => file(f)) }, room: 1000 });
  assert.equal(r.how, 'in prompt');
  assert.deepEqual(r.files.map(f => f.name), ['.proof/small.md']);
  assert.deepEqual(r.left.map(l => l.name), ['.proof/shot.png', '.cache/answer.json', '.proof/gone.md', '.proof/big.md']);
  assert.match(r.text, /- \.proof\/big\.md \(it is 2000 bytes and only \d+ are left/);
  assert.match(r.text, /- \.cache\/answer\.json \(it is no note of the run\)/);
  assert.match(r.text, /- \.proof\/gone\.md \(it cannot be read\)/);
  assert.equal(keptNotes({ saved: { files: [file('work.txt', 'commit')] } }).how, 'none');
  assert.equal(keptNotes({ saved: null }).how, 'none');
});

test('notes of 400000 bytes over the room of a job go along whole, compressed', () => {
  const root = mkdtempSync(join(tmpdir(), 'of-notes-')), kept = join(root, 'kept');
  mkdirSync(join(kept, '.proof'), { recursive: true });
  const lines = n => Array.from({ length: n }, (_, i) => `step ${i}: checked the ticket queue, ${i % 7} runs waited, result ${i * 31 % 97}\n`).join('');
  const text = lines(9000).slice(0, 400_000);
  assert.equal(Buffer.byteLength(text), 400_000);
  writeFileSync(join(kept, '.proof/progress.md'), text);
  const r = keptNotes({ saved: { kept, files: [{ path: '.proof/progress.md', where: 'kept' }] }, room: 170_339 });
  assert.equal(r.how, 'in prompt'); assert.equal(r.packed, true);
  assert.ok(Buffer.byteLength(r.text) <= 170_339);
  const b64 = /=== packed notes ===\n([^]*)\n=== end of packed notes ===/.exec(r.text)[1];
  const back = JSON.parse(gunzipSync(Buffer.from(b64.replace(/\s/g, ''), 'base64')));
  assert.deepEqual(back, [{ name: '.proof/progress.md', text }]);
  assert.ok(r.text.includes(UNPACK));
});

test('a branch already on the remote is not folded again, and no saved work changes nothing', async () => {
  const w = world();
  await stop(w, { 'work.txt': 'the work\n' });
  sh(w.repo, 'push', '-q', 'origin', `of/b-cd4a8a25abc2:refs/heads/of/b-cd4a8a25abc2`);
  const before = onOrigin(w, 'rev-parse', 'of/b-cd4a8a25abc2').trim();
  await go(w);
  assert.equal(onOrigin(w, 'rev-parse', 'of/b-cd4a8a25abc2').trim(), before, 'the remote branch was not rewritten');
  assert.equal(onOrigin(w, 'log', '--format=%s', 'main..of/b-cd4a8a25abc2').includes(BOARD_WIP), true);
  const w2 = world();
  await go(w2);
  assert.equal(w2.jobs().length, 1);
  assert.equal(onOrigin(w2, 'branch', '--list', 'of/b-cd4a8a25abc2').trim().length > 0, true, 'a plain step pushes its branch as before');
});

test('foldSaved: a saved commit in the middle goes into the next one, the tip is written again, and the files are the same', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-fold-unit-'));
  sh(root, 'init', '-q', '-b', 'main', '.');
  writeFileSync(join(root, 'a'), '1\n'); sh(root, 'add', '.'); sh(root, 'commit', '-q', '-m', 'base');
  sh(root, 'checkout', '-q', '-b', 'b');
  writeFileSync(join(root, 'b'), '2\n'); sh(root, 'add', '.'); sh(root, 'commit', '-q', '-m', BOARD_WIP);
  const mid = sh(root, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(root, 'c'), '3\n'); sh(root, 'add', '.'); sh(root, 'commit', '-q', '-m', 'real work');
  writeFileSync(join(root, 'd'), '4\n'); sh(root, 'add', '.'); sh(root, 'commit', '-q', '-m', BOARD_WIP);
  const tip = sh(root, 'rev-parse', 'HEAD').trim(), old = sh(root, 'rev-parse', 'HEAD^{tree}').trim();
  const f = await foldSaved({ git: async a => sh(root, ...a), tip, main: 'main', title: 'The goal' });
  assert.equal(sh(root, 'rev-parse', `${f.tip}^{tree}`).trim(), old);
  assert.deepEqual(sh(root, 'log', '--format=%s', `main..${f.tip}`).split('\n').filter(Boolean), ['The goal', 'real work']);
  assert.equal(f.stands[mid], sh(root, 'rev-parse', `${f.tip}~1`).trim());
  assert.equal(f.stands[tip], f.tip);
  assert.equal(await foldSaved({ git: async a => sh(root, ...a), tip: f.tip, main: 'main', title: 'x' }), null, 'a second fold finds nothing');
});
