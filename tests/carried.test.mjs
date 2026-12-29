// A run's pictures and attached files go to another machine in a ref of the run (adapters/agent/carried.mjs). Live, 2026-12-28: 13
// runs waited for a slot of the engine machine because their pictures sat in the run's folder only, each refused by both other places.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { carry, sweep, carriedNote, carriedRef, carryTarget, topFolders, CARRIED, CARRIED_MARK } from '../adapters/agent/carried.mjs';

const sh = (cwd, args, env) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
const git = async (a, env) => sh(process.cwd(), a, env);

// A remote, the run's worktree with hidden pictures and attached files, and a second checkout that stands for the other machine.
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'of-carried-')), origin = join(root, 'origin.git'), dir = join(root, 'run'), far = join(root, 'far');
  sh(root, ['init', '-q', '--bare', '-b', 'main', origin]);
  sh(root, ['clone', '-q', origin, dir]);
  writeFileSync(join(dir, '.gitignore'), '.report/\n'); writeFileSync(join(dir, 'a.txt'), 'a\n');
  sh(dir, ['add', '.']); sh(dir, ['commit', '-q', '-m', 'first']); sh(dir, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
  sh(dir, ['checkout', '-q', '-b', 'of/b-1']); sh(dir, ['push', '-q', 'origin', 'HEAD:refs/heads/of/b-1']);
  mkdirSync(join(dir, '.report/pics'), { recursive: true }); mkdirSync(join(dir, '.of-attachments'));
  writeFileSync(join(dir, '.report/pics/home.png'), 'png-1'); writeFileSync(join(dir, '.report/pics/graph [1].png'), 'png-2');
  writeFileSync(join(dir, '.of-attachments/.gitignore'), '*\n'); writeFileSync(join(dir, '.of-attachments/mock.html'), '<p>mock</p>');
  sh(root, ['clone', '-q', '-b', 'of/b-1', origin, far]);
  const pushes = [], push = async a => { pushes.push(a); return sh(dir, ['push', ...a]); };
  return { origin, dir, far, pushes, push, paths: ['.report/pics/home.png', '.report/pics/graph [1].png', '.of-attachments/.gitignore', '.of-attachments/mock.html'] };
}

test('the files reach a ref of the run and the two commands of the brief bring them into another checkout; the run\'s branch, index and folder do not change', async () => {
  const s = setup(), ref = carriedRef('of/b-1'), head = sh(s.dir, ['rev-parse', 'HEAD']), status = sh(s.dir, ['status', '--porcelain']);
  const r = await carry({ git, push: s.push, dir: s.dir, ref, paths: s.paths });
  assert.equal(r.ref, ref); assert.equal(r.reason, undefined);
  assert.equal(sh(s.dir, ['rev-parse', 'HEAD']), head, 'the branch did not move');
  assert.equal(sh(s.dir, ['status', '--porcelain']), status, 'the index and the folder are as they were');
  assert.equal(sh(s.origin, ['rev-parse', 'refs/heads/of/b-1']), head, 'the ticket branch on the remote holds no such commit');
  assert.equal(sh(s.origin, ['log', '-1', '--format=%s%x00%P', ref]).trim(), `${CARRIED_MARK}\0`, 'one commit with no parent');
  assert.deepEqual(sh(s.origin, ['ls-tree', '-r', '--name-only', '-z', ref]).split('\0').filter(Boolean).sort(), [...s.paths].sort(), 'it holds those files and nothing else');
  assert.equal(sh(s.origin, ['for-each-ref', '--format=%(refname)', 'refs/heads']).includes('carried'), false, 'no branch was made');
  // The other machine: exactly the two commands the brief gives.
  const note = carriedNote(r.ref, r.paths), cmds = [...note.matchAll(/`(git [^`]+)`/g)].map(m => m[1]);
  assert.equal(cmds.length, 2);
  assert.deepEqual(topFolders(r.paths), ['.of-attachments', '.report']);
  for (const c of cmds) execFileSync('sh', ['-c', c], { cwd: s.far });
  assert.equal(readFileSync(join(s.far, '.report/pics/graph [1].png'), 'utf8'), 'png-2');
  assert.equal(readFileSync(join(s.far, '.of-attachments/mock.html'), 'utf8'), '<p>mock</p>');
  assert.equal(readFileSync(join(s.far, 'a.txt'), 'utf8'), 'a\n', 'its own files stay');
  assert.equal(sh(s.far, ['status', '--porcelain']).trim(), '', 'nothing of them is in a commit or the index there');
});

test('the same files go once; a changed picture goes again; a missing file and a set that is too large stay with their reason', async () => {
  const s = setup(), ref = carriedRef('of/b-1');
  const one = await carry({ git, push: s.push, dir: s.dir, ref, paths: s.paths });
  const two = await carry({ git, push: s.push, dir: s.dir, ref, paths: s.paths, last: one.tree });
  assert.equal(two.tree, one.tree); assert.equal(s.pushes.length, 1, 'no second push of the same files');
  writeFileSync(join(s.dir, '.report/pics/home.png'), 'png-new');
  const three = await carry({ git, push: s.push, dir: s.dir, ref, paths: s.paths, last: one.tree });
  assert.notEqual(three.tree, one.tree); assert.equal(s.pushes.length, 2);
  assert.match((await carry({ git, push: s.push, dir: s.dir, ref, paths: [...s.paths, '.report/gone.png'] })).reason, /gone\.png is not in the run's folder/);
  assert.match((await carry({ git, push: s.push, dir: s.dir, ref, paths: s.paths, max: 4 })).reason, /over the 0 MB one step takes along/);
  assert.match((await carry({ git, push: async () => { throw new Error('remote: refused'); }, dir: s.dir, ref, paths: s.paths })).reason, /could not be pushed .*refused/);
  const hook = async () => { throw new Error('Command failed: git push\nspillproof pre-push: refused: old-history x1'); };
  assert.match((await carry({ git, push: hook, dir: s.dir, ref, paths: s.paths })).reason, /\(spillproof pre-push: refused: old-history x1\)/);
  assert.equal(existsSync(join(s.dir, '.git/index.lock')), false);
});

test('with the remote\'s main the commit sits on top of it and still holds only the files; a main that does not resolve gives no parent', async () => {
  const s = setup(), ref = carriedRef('of/b-1'), main = sh(s.origin, ['rev-parse', 'refs/heads/main']).trim();
  const r = await carry({ git, push: s.push, dir: s.dir, ref, paths: s.paths, main: 'refs/remotes/origin/main' });
  assert.equal(r.reason, undefined);
  assert.equal(sh(s.origin, ['log', '-1', '--format=%P', ref]).trim(), main);
  assert.equal(sh(s.origin, ['rev-list', '--max-parents=0', ref]), sh(s.origin, ['rev-list', '--max-parents=0', 'refs/heads/main']));
  assert.deepEqual(sh(s.origin, ['ls-tree', '-r', '--name-only', '-z', ref]).split('\0').filter(Boolean).sort(), [...s.paths].sort());
  for (const c of [...carriedNote(r.ref, r.paths).matchAll(/`(git [^`]+)`/g)].map(m => m[1])) execFileSync('sh', ['-c', c], { cwd: s.far });
  assert.equal(readFileSync(join(s.far, '.of-attachments/mock.html'), 'utf8'), '<p>mock</p>');
  assert.equal(readFileSync(join(s.far, 'a.txt'), 'utf8'), 'a\n');
  assert.equal(sh(s.far, ['status', '--porcelain']).trim(), '');
  await carry({ git, push: s.push, dir: s.dir, ref, paths: s.paths, main: 'refs/remotes/origin/gone' });
  assert.equal(sh(s.origin, ['log', '-1', '--format=%P', ref]).trim(), '');
});

test('the ref of a run that has ended is deleted with its row; an open run and another repository keep theirs', async () => {
  const s = setup(), kv = new Map();
  const db = { kvKeys: p => [...kv.keys()].filter(k => k.startsWith(p)), kvJson: k => JSON.parse(kv.get(k)), kvDelete: k => kv.delete(k) };
  for (const [run, branch, repo] of [['T-1#1', 'of/b-1', 'app'], ['T-2#1', 'of/b-2', 'app'], ['T-3#1', 'of/b-3', 'other']]) {
    const r = await carry({ git, push: s.push, dir: s.dir, ref: carriedRef(branch), paths: s.paths });
    kv.set(`${CARRIED}${run}`, JSON.stringify({ ref: r.ref, tree: r.tree, repo }));
  }
  await sweep({ db, repo: 'app', push: s.push, open: id => id === 'T-2#1' });
  const left = sh(s.origin, ['for-each-ref', '--format=%(refname)', 'refs/of']).trim().split('\n').sort();
  assert.deepEqual(left, [carriedRef('of/b-2'), carriedRef('of/b-3')]);
  assert.deepEqual([...kv.keys()].sort(), [`${CARRIED}T-2#1`, `${CARRIED}T-3#1`]);
  await sweep({ db, repo: 'app', push: s.push, open: () => false });
  await sweep({ db, repo: 'app', push: s.push, open: () => false });
  assert.deepEqual([...kv.keys()], [`${CARRIED}T-3#1`], 'a ref already gone is no fault');
});

// A public repository's files go to a private repository named in the settings, never to the public one.
test('carryTarget: a private repository keeps its own files; a public one sends them to the named private repository only; with none they stay', async () => {
  const kind = { 'o/pub': 'public', 'o/priv': 'private', 'o/files': 'private', 'o/also-pub': 'public' };
  const closed = async s => { if (!kind[s]) throw new Error('unread'); return kind[s] === 'private'; };
  assert.equal(await carryTarget({ own: 'o/priv', closed, carryRepo: 'o/files' }), 'origin', 'its own remote');
  assert.equal(await carryTarget({ own: 'o/pub', closed, carryRepo: 'o/files' }), 'https://github.com/o/files.git');
  assert.equal(await carryTarget({ own: 'o/pub', closed, carryRepo: null }), null, 'no carry repository: the files stay');
  assert.equal(await carryTarget({ own: 'o/pub', closed, carryRepo: 'o/also-pub' }), null, 'a public carry repository is never used');
  assert.equal(await carryTarget({ own: 'o/pub', closed, carryRepo: 'o/unknown' }), null, 'a repository that cannot be read is not private');
  assert.equal(await carryTarget({ own: 'o/pub', closed, carryRepo: 'o/pub' }), null, 'never the public repository itself');
  assert.equal(await carryTarget({ own: 'o/unread', closed, carryRepo: 'o/files' }), 'https://github.com/o/files.git');
  assert.equal(await carryTarget({ own: 'o/pub', closed, carryRepo: null, pictures: true }), 'origin', 'pictures alone go to the public repository itself');
  assert.equal(await carryTarget({ own: 'o/pub', closed, carryRepo: 'o/files', pictures: true }), 'https://github.com/o/files.git', 'a private place is used first');
  assert.equal(await carryTarget({ own: 'o/pub', closed, carryRepo: null, pictures: false }), null, 'an attached file never goes to a public repository');
  assert.equal(await carryTarget({ own: null, closed, carryRepo: null, pictures: true }), null, 'no repository: nowhere to go');
});

test('the files of a public repository\'s run reach the private repository and never the public one; the brief\'s commands fetch them from there', async () => {
  const s = setup(), root = join(s.origin, '..'), priv = join(root, 'private.git');
  sh(root, ['init', '-q', '--bare', '-b', 'main', priv]);
  const ref = carriedRef('of/b-1'), pushes = [];
  const push = async a => { pushes.push(a); return sh(s.dir, ['push', ...a.map(x => (x === priv ? priv : x))]); };
  const r = await carry({ git, push, dir: s.dir, ref, paths: s.paths, at: priv });
  assert.equal(r.reason, undefined);
  assert.equal(pushes.length, 1); assert.equal(pushes[0][2], priv, 'the push names the private repository');
  assert.equal(sh(priv, ['for-each-ref', '--format=%(refname)', ref]).trim(), ref);
  assert.equal(sh(s.origin, ['for-each-ref', '--format=%(refname)', 'refs/of']).trim(), '', 'the public repository holds no such ref');
  const cmds = [...carriedNote(r.ref, r.paths, priv).matchAll(/`(git [^`]+)`/g)].map(m => m[1]);
  for (const c of cmds) execFileSync('sh', ['-c', c], { cwd: s.far });
  assert.equal(readFileSync(join(s.far, '.of-attachments/mock.html'), 'utf8'), '<p>mock</p>');
  // The sweep deletes the ref where it went.
  const db = { kvKeys: () => [`${CARRIED}run-1`], kvJson: () => ({ ref, repo: 'o/pub', at: priv }), kvDelete() { this.gone = true; } };
  await sweep({ db, repo: 'o/pub', push: async a => { sh(s.dir, ['push', ...a]); }, open: () => false });
  assert.equal(db.gone, true);
  assert.equal(sh(priv, ['for-each-ref', '--format=%(refname)', ref]).trim(), '', 'the ref is gone');
});
