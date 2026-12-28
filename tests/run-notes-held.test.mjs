// A file a repository already holds under .proof/ or .report/ is no note of a run: it is not saved as one, does not count toward the
// size that ties a run to one machine, and is never added to a pull request. A note the run changed or added still goes along whole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { saveWork } from '../adapters/agent/save-work.mjs';
import { keptNotes } from '../adapters/agent/notes.mjs';
import { END_CHECKS, GO } from '../src/end-checks.mjs';

const sh = (cwd, ...a) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
const git = cwd => (...a) => sh(cwd, ...a);

// A repository whose main holds 800 KB under .proof/ (tracked, though a run's worktree ignores the folder).
function repoWithProof() {
  const dir = mkdtempSync(join(tmpdir(), 'of-held-'));
  sh(dir, 'init', '-q', '-b', 'main', '.');
  mkdirSync(join(dir, '.proof'), { recursive: true });
  for (let i = 0; i < 20; i++) writeFileSync(join(dir, `.proof/old-${i}.md`), `${i}:`.padEnd(40_000, `line ${i} of an old note\n`));
  writeFileSync(join(dir, '.gitignore'), '.proof/\n.report/\n');
  sh(dir, 'add', '-f', '.'); sh(dir, 'commit', '-q', '-m', 'first');
  return dir;
}

test('notes the commit holds are not saved, so 800 KB under .proof/ never ties a run to one machine', async () => {
  const dir = repoWithProof(), kept = join(dir, '..', `kept-${Date.now()}`);
  const saved = await saveWork({ path: dir, git: git(dir), words: async () => [], kept });
  assert.deepEqual(saved.files.filter(f => f.path.startsWith('.proof/')), []);
  const r = keptNotes({ saved: { ...saved, kept }, dir, room: 170_339 });
  assert.equal(r.how, 'none');
});

test('a note the run changed or added still goes along whole', async () => {
  const dir = repoWithProof(), kept = join(dir, '..', `kept-${Date.now()}-b`);
  writeFileSync(join(dir, '.proof/old-3.md'), 'changed by the run\n');
  writeFileSync(join(dir, '.proof/progress.md'), 'new note\n');
  const saved = await saveWork({ path: dir, git: git(dir), words: async () => [], kept });
  assert.deepEqual(saved.files.filter(f => f.path.startsWith('.proof/')).map(f => f.path).sort(), ['.proof/old-3.md', '.proof/progress.md']);
  const r = keptNotes({ saved: { ...saved, kept }, dir, room: 170_339 });
  assert.equal(r.how, 'in prompt');
  assert.deepEqual(r.files.map(f => f.name).sort(), ['.proof/old-3.md', '.proof/progress.md']);
  assert.match(r.text, /changed by the run/);
});

test('an older saved entry that counted held files reads as no notes', () => {
  const dir = repoWithProof(), kept = join(dir, '..', `kept-${Date.now()}-c`);
  mkdirSync(join(kept, '.proof'), { recursive: true });
  const files = [];
  for (let i = 0; i < 20; i++) { const p = `.proof/old-${i}.md`; writeFileSync(join(kept, p), execFileSync('git', ['show', `HEAD:${p}`], { cwd: dir })); files.push({ path: p, where: 'kept' }); }
  assert.equal(keptNotes({ saved: { kept, files, head: sh(dir, 'rev-parse', 'HEAD').trim() }, dir, room: 170_339 }).how, 'none');
  assert.equal(keptNotes({ saved: { kept, files }, room: 170_339 }).how, 'in prompt'); // with no checkout the files are notes, as before
});

test('a pull request that adds a file under .proof/ or .report/ goes back once; held files are not added', async () => {
  const check = END_CHECKS.find(f => f.name === 'noRunFolderFiles');
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', body: 'b', job: 'build', repo: 'app' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const step = { id: 'make', kind: 'agent', index: 'i.md' };
  const mk = added => ({ db, run: 'r1', sid: 'build/make', at: 'r1:build/make', step, ticket: db.ticket('T-1'), runbook: { id: 'build', steps: [step, { id: 'push', kind: 'code', run: 'github.push' }] },
    adapters: { github: { addedFiles: async () => added } }, out: { status: 'done', result: 'built' }, refuse: () => true });
  const bad = await check(mk(['src/a.mjs', '.proof/progress.md', '.report/x.md']));
  assert.match(bad.back.text, /\.proof\/progress\.md, \.report\/x\.md/);
  assert.equal(await check(mk(['src/a.mjs'])), GO);
});

// The run tied here by an older entry (its notes counted files the commit holds) goes free at its next step.
test('an old mark that kept a run here for the size of held notes is dropped at start, and the step runs', async () => {
  const { mkdtempSync: mk, writeFileSync: wf, mkdirSync: md } = await import('node:fs');
  const { worktrees } = await import('../adapters/agent/worktree.mjs');
  const { cliAgent } = await import('../adapters/agent/cli.mjs');
  const { PLACE } = await import('../adapters/agent/remote.mjs');
  const root = mk(join(tmpdir(), 'of-lift-')), origin = join(root, 'origin.git'), repo = join(root, 'repo');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin); sh(root, 'clone', '-q', origin, repo);
  md(join(repo, '.proof'), { recursive: true }); wf(join(repo, '.proof/old.md'), 'an old note\n'); wf(join(repo, 'a.txt'), 'a\n');
  sh(repo, 'add', '-f', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  const db = open(':memory:', { now: () => 1e12 });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'Add it', body: 'Add it' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
  const kept = join(root, 'kept'); md(join(kept, '.proof'), { recursive: true }); wf(join(kept, '.proof/old.md'), 'an old note\n');
  db.addEntry({ ticket: 'T-1', kind: 'saved', key: 'saved:T-1#0:1', body: { run: 'T-1#0', head: sh(repo, 'rev-parse', 'HEAD').trim(), files: [{ path: '.proof/old.md', where: 'kept' }], kept, commits: [] } });
  db.addEntry({ ticket: 'T-1', kind: 'note', key: 'stays-here:T-1#1:1', body: { text: 'This step runs on the engine machine: the saved notes are 792383 bytes (274359 compressed), over the 170339 a job there takes.' } });
  db.kv('stayswhy:T-1#1', 'it stays on this machine'); // as an older engine left it
  const { dropOldMarks } = await import('../src/old-marks.mjs');
  dropOldMarks(db);
  assert.equal(db.kv('stayswhy:T-1#1'), null, 'the engine start drops the old mark');
  const run = async (cmd, args, o) => (cmd !== 'git' ? 'RESULT: {"status":"done","result":"ran"}\n' : execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...args], { cwd: o?.cwd, encoding: 'utf8' }));
  const agent = cliAgent({ repo, worktrees: join(root, 'wt'), base: 'origin/main', run, git: run, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, home: root, remoteSlots: { cmd: [process.execPath, 'x'], slots: 1, repos: ['r'] } });
  assert.equal((await agent.run({ db, run: 'T-1#1', step: { id: 's1' }, ticket: db.ticket('T-1'), outputs: {} })).status, 'done');
});
