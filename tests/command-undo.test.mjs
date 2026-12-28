// A command that cannot be undone (the place `undo`): the first press runs only the steps before it and the card asks again; a second press is
// good for that one command, for 10 minutes; a failed check of the copy stops the run before the loss; the engine writes its own loss line.
// Every name here is made up; each command stands in for a small node program that writes a marker file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { ask, rewriteQuestion } from '../src/questions.mjs';
import { press, view, recover, runOf, decide, ASK_MS } from '../src/command-run.mjs';
import { placeOf } from '../src/command-place.mjs';

let counter = 0;
const mark = (dir, name) => ['node', '-e', `require('fs').writeFileSync(${JSON.stringify(join(dir, name))}, 'x')`];
const SAID = { lost: 'The old branch is gone for good.', kept: 'Every other branch stays.' };
function world(commands, { facts = {}, now = { t: 1_000_000 }, fail = [] } = {}) {
  const db = open(':memory:'), id = `UND-${++counter}`, dir = mkdtempSync(join(tmpdir(), 'command-undo-test-'));
  db.upsertTicket({ id, source: 's', job: 'build', intent: 'open' });
  ask(db, id, { need: { kind: 'ticket' }, text: 'Run these commands?', commands, commandFacts: { ...SAID, ...facts }, suggestion: 'I will run the commands', evidence: ['made up'], choices: ['I will run the commands'] });
  const programs = {};
  commands.forEach((c, i) => { programs[c] = fail.includes(c) ? ['node', '-e', 'process.exit(3)'] : mark(dir, `m${i}`); });
  if (facts.check) programs[facts.check] = fail.includes(facts.check) ? ['node', '-e', 'process.exit(3)'] : mark(dir, 'check');
  const d = { env: () => ({ self: 'host-1', folder: dir }), argvFor: c => programs[c], receivers: () => null, cwd: dir, promptMs: 150, tick: 20, idleMs: 60_000, now: () => now.t };
  const fp = () => decide(db.openQuestion(id).body, d).fingerprint;
  const go = async (over = {}) => { const r = press(db, { ticket: id, round: 1, fingerprint: fp(), by: 'owner', ...over }, d); await r.done; return r; };
  return { db, id, dir, d, go, now, fp, run: () => runOf(db, id, 1), has: n => existsSync(join(dir, n)) };
}

const KINDS = {
  'delete files': 'rm -rf old-build',
  'push over or delete remote history': 'git push --force origin main',
  'rewrite history': 'git reset --hard v1',
  'delete a branch': 'git branch -D old-work',
  'delete a tag': 'git tag -d v0',
  'delete saved work': 'git stash drop stash@0',
  'delete a repository': 'gh repo delete old-repo',
  'make public': 'gh repo edit old-repo --visibility public',
  'delete a release': 'gh release delete v0',
  'publish': 'npm publish pkg',
  'merge or close': 'gh pr merge 5',
  'delete data': 'gh run delete 5',
  'delete a volume or data': 'docker volume rm vol-1',
};

for (const [kind, cmd] of Object.entries(KINDS)) {
  test(`${kind}: the first press does not start it, and the engine writes its own loss line`, async () => {
    const w = world([cmd]);
    const r = await w.go();
    assert.equal(r.state, 'asking');
    assert.equal(w.has('m0'), false, 'the command did not start');
    assert.equal(w.run().state, 'asking');
    assert.equal(w.db.openQuestion(w.id) !== null, true, 'the question stays open');
    const lines = placeOf([cmd], SAID, { self: 'host-1' }).losses.map(l => l.line);
    assert.match(lines[0], new RegExp(`^Loss: ${kind}\\. Target: \\S`));
    assert.deepEqual(view(w.db, w.id, 1, w.d).undo.lines, lines);
  });
}

test('the first press runs only the steps before the first command that cannot be undone, then the card asks again; the second press runs that one command and stops at the next', async () => {
  const w = world(['pwd', 'git branch -D a', 'date', 'git tag -d b', 'whoami']);
  await w.go();
  assert.deepEqual([w.has('m0'), w.has('m1'), w.has('m2')], [true, false, false]);
  assert.equal(w.run().state, 'asking');
  assert.equal(view(w.db, w.id, 1, w.d).undo.safeFirst, true);
  assert.equal(view(w.db, w.id, 1, w.d).undo.commandEnterStarts, false);
  await w.go({ confirm: true });
  assert.deepEqual([w.has('m1'), w.has('m2'), w.has('m3')], [true, true, false], 'the approved command and what follows it, not the next loss');
  assert.equal(w.run().state, 'asking');
  await w.go({ confirm: true });
  assert.equal(w.run().state, 'done');
  assert.equal(w.has('m4'), true);
});

test('when the first command cannot be undone the first press runs nothing and the card asks at once', async () => {
  const w = world(['git branch -D a', 'pwd']);
  await w.go();
  assert.equal(w.run().state, 'asking');
  assert.equal(w.run().next, 0);
  assert.equal(w.has('m0') || w.has('m1'), false);
});

test('a confirm without a question asked first is only a first press', async () => {
  const w = world(['git branch -D a']);
  await w.go({ confirm: true });
  assert.equal(w.has('m0'), false);
  assert.equal(w.run().state, 'asking');
});

test('a failed check of the copy stops the run before the loss; a good check lets it start', async () => {
  const bad = world(['git branch -D a'], { facts: { copy: true, check: 'pwd' }, fail: ['pwd'] });
  await bad.go();
  await bad.go({ confirm: true });
  assert.equal(bad.run().state, 'failed');
  assert.match(bad.run().reason, /check of the copy failed/);
  assert.equal(bad.has('m0'), false, 'the loss did not start');
  const good = world(['git branch -D a'], { facts: { copy: true, check: 'pwd' } });
  await good.go();
  await good.go({ confirm: true });
  assert.equal(good.has('check'), true);
  assert.equal(good.has('m0'), true);
  assert.equal(good.run().state, 'done');
});

test('a copy with no check from the fixed list, or no words on what is lost and kept, goes back to the build', async () => {
  const noCheck = world(['git branch -D a'], { facts: { copy: true } });
  await assert.rejects(async () => noCheck.go(), /copy is made first/);
  const noWords = world(['git branch -D a'], { facts: { lost: '', kept: '' } });
  await assert.rejects(async () => noWords.go(), /what is lost and what is kept/);
  assert.match(decide(noWords.db.openQuestion(noWords.id).body, noWords.d).undo.lines[0], /^Loss: delete a branch\. Target: a\.$/, 'the engine line is there without the build\'s words');
});

test('a second press that comes after 10 minutes is asked again', async () => {
  const w = world(['pwd', 'git branch -D a']);
  await w.go();
  let calls = 0; // the press reads the clock once; the run reads it after the approval has run out
  const r = press(w.db, { ticket: w.id, round: 1, fingerprint: w.fp(), by: 'owner', confirm: true }, { ...w.d, now: () => (calls++ === 0 ? w.now.t : w.now.t + ASK_MS + 1) });
  await r.done;
  assert.equal(w.has('m1'), false);
  assert.equal(w.run().state, 'asking');
  assert.equal(w.run().approved, null);
});

test('a restart takes the approval away, and a changed list or a failed step asks again', async () => {
  const a = world(['git branch -D a']);
  await a.go();
  press(a.db, { ticket: a.id, round: 1, fingerprint: a.fp(), by: 'owner', confirm: true }, { ...a.d, argvFor: () => ['node', '-e', 'setTimeout(() => {}, 3000)'] });
  await new Promise(r => setTimeout(r, 100));
  const { isActive, stop } = await import('../src/step-run.mjs');
  stop(`${a.id}#1`);
  for (let i = 0; i < 100 && isActive(`${a.id}#1`); i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(a.run().approved, null);
  await a.go();
  assert.equal(a.run().state, 'asking', 'the next press only asks');

  const b = world(['git branch -D a']);
  await b.go();
  const old = b.fp();
  rewriteQuestion(b.db, b.id, { round: 1, text: 'Run these commands?', choices: ['I will run the commands'], commands: ['git branch -D a', 'git tag -d t'] });
  assert.throws(() => press(b.db, { ticket: b.id, round: 1, fingerprint: old, by: 'owner', confirm: true }, b.d), /card changed/);

  const c = world(['git branch -D a'], { fail: ['git branch -D a'] });
  await c.go();
  await c.go({ confirm: true });
  assert.equal(c.run().state, 'failed');
  await c.go({ confirm: true });
  assert.equal(c.run().state, 'asking', 'after a failed step the loss asks again');
});

test('an engine restart marks a running approved step unknown with no approval', () => {
  const w = world(['git branch -D a']);
  w.db.addEntry({ ticket: w.id, kind: 'command-run', key: `command-run:${w.id}:1:1`, body: { ticket: w.id, round: 1, fingerprint: 'f', state: 'running', approved: { index: 0, until: 9e15 }, steps: [{ command: 'git branch -D a', state: 'running' }] } });
  recover(w.db);
  assert.equal(w.run().state, 'unknown');
  assert.equal(w.run().approved, null);
});

test('a loss command with a target the engine cannot name is nowhere', () => {
  assert.equal(placeOf(['git branch -D'], {}, { self: 'h' }).place, 'nowhere');
  assert.match(placeOf(['git branch -D'], {}, { self: 'h' }).reason, /cannot name/);
});
