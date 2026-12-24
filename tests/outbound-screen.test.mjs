import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { builtins } from '../src/steps.mjs';
import { screened } from '../src/engine.mjs';
import { runJob } from '../src/runner.mjs';
import { answer, takeNote } from '../src/questions.mjs';
import { open } from '../src/db.mjs';
import { github } from '../adapters/github.mjs';
import { exec } from '../adapters/exec.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { screenDiff, screenState, screenHistory, GENERIC } from '../src/screen.mjs';
import { replyJob } from '../src/questions.mjs';

// The steps over adapters that carry the engine's outbound screen.
const wire = (adapters, screen, db) => builtins(screened(adapters, { screen, db }), { screen });
const dir = () => mkdtempSync(join(tmpdir(), 'of-screen-'));
const wordsFile = (...w) => { const f = join(dir(), 'words.txt'); writeFileSync(f, ['# private words', ...w].join('\n')); return f; };
const diffOf = (path, lines) => [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', ...lines].join('\n');
// A hub whose branch holds the given diff; pushes are recorded.
const hubWith = (diff, known = []) => {
  const pushed = [];
  return { pushed, diff: async () => diff, named: async h => known.includes(h), push: async a => { pushed.push(a.branch); return a.branch; }, openPr: async () => 'https://github.com/o/r/pull/1' };
};
const push = async (hub, screen = {}, { db = open(':memory:'), branch = 'of/T-1' } = {}) => {
  const { code } = wire({ github: hub }, screen, db);
  return code['github.push']({ db, ticket: { id: 'T-1' }, outputs: {}, step: { branch } });
};
const stopOf = async p => { try { await p; } catch (e) { return e; } assert.fail('the screen let it through'); };

test('outbound-screen-protected-path-stops-the-push', async () => {
  // Beside other work: a change that is only its stopped lines has its own choices (tests/screen-take-out.test.mjs).
  const hub = hubWith([diffOf('deploy/keys.conf', ['+a = 1']), diffOf('src/a.js', ['+x'])].join('\n'));
  const e = await stopOf(push(hub, { protected: ['deploy/**'] }));
  assert.equal(e.blocked, true);
  assert.match(e.question.body, /protected/);
  assert.match(e.question.body, /deploy\/keys\.conf \+a = 1/);
  assert.deepEqual(e.question.choices.map(c => c.label), ['Send them', 'Take them out', 'Stop']);
  assert.deepEqual(e.question.choices.map(c => c.description), ['These lines go out in the change as they are.', 'The agent deletes these lines from the change and sends it again.', 'Nothing goes out. This run ends.']);
  assert.deepEqual(hub.pushed, []);
  // The generic default protects nothing.
  await push(hub);
  assert.deepEqual(hub.pushed, ['of/T-1']);
});

test('outbound-screen-removed-lines-never-stop-the-push', async () => {
  // A deletion is the agent's work, not a leak (owner, 2026-12-13): 991 removed lines stopped OSS-2598.
  const hub = hubWith(diffOf('a.js', Array.from({ length: 991 }, (_, i) => `-line ${i}`)));
  await push(hub);
  await push(hub, { maxDeletions: 10 }); // an older config's cap is read and ignored
  assert.deepEqual(hub.pushed, ['of/T-1', 'of/T-1']);
});

test('outbound-screen-a-new-web-address-never-stops-the-push', async () => {
  // A deny list, not an allow list (owner, 2026-12-12): a private address goes in the private word list.
  const diff = diffOf('a.js', ['-fetch("https://old.example.org/x")', '+fetch("https://new.example.net/z")', '+see https://docs.example.com/a']);
  const hub = hubWith(diff);
  await push(hub);
  assert.deepEqual(hub.pushed, ['of/T-1']);
});

test('outbound-screen-an-added-credential-stops-the-push-and-is-never-quoted', async () => {
  const token = `ghp_${'a'.repeat(36)}`, pem = `${['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ')}`;
  for (const line of [`+token = "${token}"`, `+${pem}`]) {
    const hub = hubWith(diffOf('src/a.js', [line]));
    // The first stop goes back to the builder (a test sample cannot be told from a real key); the second asks the owner.
    const db = open(':memory:');
    const back = await stopOf(push(hub, {}, { db }));
    assert.match(back.sendBack, /src\/a\.js has the shape of a credential/);
    db.addEntry({ ticket: 'T-1', kind: 'instruction', key: back.ownerKey, body: { text: back.sendBack } });
    const e = await stopOf(push(hub, {}, { db }));
    assert.match(e.question.evidence, /secret \(1 line\)/);
    for (const t of [e.question.text, e.question.body, back.sendBack, back.message]) assert.doesNotMatch(t, /ghp_|PRIVATE/);
    assert.deepEqual(hub.pushed, []);
  }
  // A credential that a diff removes, or text that only looks near one, is no stop.
  const ok = hubWith(diffOf('src/a.js', [`-token = "${token}"`, '+token = process.env.TOKEN', '+const risk_assessment_of_everything = 1']));
  await push(ok);
  assert.deepEqual(ok.pushed, ['of/T-1']);
});

test('outbound-screen-private-word-in-diff-file-name-or-branch-stops-the-push', async () => {
  const words = wordsFile('secret[- ]?project', 'ACME-\\d+');
  for (const [diff, branch] of [[diffOf('a.md', ['+about Secret Project']), 'of/T-1'], [diffOf('notes/acme-12.md', ['+plain']), 'of/T-1'], [diffOf('a.md', ['+plain']), 'of/ACME-7']]) {
    const hub = hubWith(diff);
    const e = await stopOf(push(hub, { wordsFile: words }, { branch }));
    // It goes back to the build, never to the owner, and names the word it found, and only the word, not its line.
    assert.equal(e.question, undefined);
    assert.match(e.message, /private-words/);
    assert.match(e.sendBack, /"(secret project|acme-\d+)"/i);
    assert.doesNotMatch(e.sendBack, /about Secret Project|plain/);
    assert.deepEqual(hub.pushed, []);
  }
  // A removed line with the word is not a leak.
  const hub = hubWith(diffOf('a.md', ['-about secret project', '+about it']));
  await push(hub, { wordsFile: words });
  assert.deepEqual(hub.pushed, ['of/T-1']);
});

test('outbound-screen-private-word-in-a-public-comment-or-ticket-is-written-as-a-generic-phrase', async () => {
  const words = wordsFile('secret project');
  const posted = [], made = [];
  const tracker = { comment: async (id, t) => posted.push(t), create: async t => { made.push(t); return { id: `N-${made.length}` }; } };
  const opened = [];
  const hub = { openPr: async a => { opened.push(a); return 'https://github.com/o/r/pull/1'; } };
  const db = open(':memory:');
  const { code } = wire({ github: hub, tracker }, { wordsFile: words }, db);
  db.upsertTicket({ id: 'T-1', title: 't', source: 'local', intent: 'open' });
  const ctx = x => ({ db, run: 'r1', ticket: { id: 'T-1', title: 'Fix the page' }, outputs: {}, step: {}, ...x });
  // A public comment and a new ticket are written again with the generic phrase, as a pull request is: nothing stops, nothing is asked.
  await code['tracker.comment'](ctx({ outputs: { make: { result: 'did the secret project' } } }));
  const review = { verdict: 'more', tickets: [{ title: 'Next part of the secret project' }] };
  await code['outcome.apply'](ctx({ outputs: { review } })).catch(() => {});
  assert.equal(db.openQuestion('T-1'), null);
  assert.ok(posted.length === 1 && !/secret project/i.test(posted[0]) && posted[0].includes(GENERIC), posted[0]);
  assert.ok(made.every(t => !/secret project/i.test(`${t.title}\n${t.body ?? ''}`)), JSON.stringify(made));
  await code['github.pr.open'](ctx());
  assert.equal(opened.length, 1);
});

test('private-names-in-a-public-pull-request-and-release-are-written-as-a-generic-phrase', async () => {
  const words = wordsFile('acme', 'gadgets');
  const opened = [], released = [];
  const hub = { visibility: async () => 'public', openPr: async a => { opened.push(a); return 'u'; }, release: async a => { released.push(a); return 'u'; } };
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', title: 't', source: 'local', intent: 'open' });
  const g = screened({ github: hub }, { screen: { wordsFile: words }, db }).github;
  await g.openPr({ ticket: 'T-1', branch: 'of/T-1', title: 'Speed up Acme CI', body: 'Same as Gadgets.' });
  await g.release({ ticket: 'T-1', tag: 'v1', title: 'v1', notes: 'Built for Acme' });
  assert.deepEqual([opened[0].title, opened[0].body, released[0].notes], ['Speed up a private repository CI', 'Same as a private repository.', 'Built for a private repository']);
  assert.equal(db.entries('T-1', 'question').length, 0);
  // A word in a branch name cannot be rewritten: it goes back to the build, never to the owner.
  const named = await stopOf(g.openPr({ ticket: 'T-1', branch: 'of/acme-fix', title: 'x', body: 'y' }));
  assert.deepEqual([named.question, /branch name: "acme"/.test(named.sendBack)], [undefined, true]);
});

test('a-private-repository-is-not-screened-for-private-words', async () => {
  const words = wordsFile('acme');
  const opened = [], pushed = [];
  const hub = { visibility: async () => 'private', diff: async () => diffOf('a.md', ['+Acme notes']), named: async () => true, push: async a => { pushed.push(a.branch); return a.branch; }, openPr: async a => { opened.push(a); return 'u'; } };
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', title: 't', source: 'local', intent: 'open' });
  const g = screened({ github: hub }, { screen: { wordsFile: words }, db }).github;
  await g.push({ ticket: 'T-1', branch: 'of/T-1' });
  await g.openPr({ ticket: 'T-1', branch: 'of/T-1', title: 'Acme CI', body: 'Acme' });
  assert.deepEqual([pushed, opened[0].title], [['of/T-1'], 'Acme CI']);
  // The other rules still run there.
  const secret = screened({ github: { ...hub, diff: async () => diffOf('a.md', ['+sk-' + 'a'.repeat(30)]) } }, { screen: { wordsFile: words }, db }).github;
  assert.match((await stopOf(secret.push({ ticket: 'T-1', branch: 'of/T-1' }))).sendBack, /shape of a credential/);
  // A public one still stops a private word in its diff, and sends it back to the build.
  const open2 = screened({ github: { ...hub, visibility: async () => 'public' } }, { screen: { wordsFile: words }, db }).github;
  assert.match((await stopOf(open2.push({ ticket: 'T-1', branch: 'of/T-1' }))).sendBack, /"Acme"/);
});

test('child-tickets-for-the-private-tracker-keep-their-words-and-a-public-one-gets-the-generic-phrase', async () => {
  const words = wordsFile('acme');
  const db = open(':memory:');
  const made = [], tracker = { create: async t => { made.push(t); return { id: `N-${made.length}` }; }, forDb() { return this; } };
  await screened({ tracker }, { screen: { wordsFile: words }, db }).tracker.forDb(db).create({ title: 'Audit Acme', body: 'Acme CI' });
  await screened({ tracker }, { screen: { wordsFile: words, tracker: false }, db }).tracker.create({ title: 'Audit Acme', body: 'Acme CI' });
  assert.deepEqual(made, [{ title: `Audit ${GENERIC}`, body: `${GENERIC} CI` }, { title: 'Audit Acme', body: 'Acme CI' }]);
});

test('the-github-adapter-reads-whether-its-repository-is-private', async () => {
  const run = out => async () => out;
  assert.equal(await github({ repo: 'o/r', run: run('{"private":true}'), guard: { before: async () => {} } }).visibility(), 'private');
  assert.equal(await github({ repo: 'o/r', run: run('{"private":false}'), guard: { before: async () => {} } }).visibility(), 'public');
  assert.equal(await github({ repo: 'o/r', run: async () => { throw new Error('nope'); }, guard: { before: async () => {} } }).visibility(), null);
});

test('outbound-screen-refuses-when-the-word-list-cannot-be-read', async () => {
  const hub = hubWith(diffOf('a.md', ['+plain']));
  const e = await stopOf(push(hub, { wordsFile: join(dir(), 'missing.txt') }));
  assert.equal(e.kind, 'refused');
  assert.match(e.message, /private word list cannot be read/);
  const bad = { ...hubWith(''), diff: async () => { throw new Error('unknown revision'); } };
  const e2 = await stopOf(push(bad));
  assert.equal(e2.kind, 'refused');
  assert.match(e2.message, /diff cannot be read/);
  assert.equal(e2.faultCause, 'diff-unreadable');
  assert.deepEqual(hub.pushed, []);
});

test('outbound-screen-refuses-a-missing-empty-or-stale-word-list', async () => {
  const d = dir(), source = join(d, 'source.txt'), list = join(d, 'words.txt');
  writeFileSync(source, 'where the words come from');
  const at = (f, s) => utimesSync(f, s, s);
  const refused = async (screen, why) => {
    const hub = hubWith(diffOf('a.md', ['+plain']));
    const e = await stopOf(push(hub, screen));
    assert.equal(e.kind, 'refused');
    assert.match(e.message, why);
    assert.deepEqual(hub.pushed, []);
    assert.equal(screenState(screen).ok, false);
  };
  await refused({ wordsFile: join(d, 'gone.txt'), wordsSources: [source] }, /private word list cannot be read: it is missing/);
  writeFileSync(list, '# only a comment\n\n');
  await refused({ wordsFile: list }, /private word list is empty/);
  writeFileSync(list, 'acme\n');
  at(list, 1000); at(source, 2000);
  await refused({ wordsFile: list, wordsSources: [source] }, /private word list is stale: it is older than .*source\.txt/);
  await refused({ wordsFile: list, wordsSources: [join(d, 'no-source')] }, /source of the private word list cannot be read/);
  // A fresh list (newer than every source) screens as before: a plain line passes, a private word stops.
  at(list, 3000);
  const fresh = { wordsFile: list, wordsSources: [source] };
  const hub = hubWith(diffOf('a.md', ['+plain']));
  await push(hub, fresh);
  assert.deepEqual(hub.pushed, ['of/T-1']);
  assert.equal(screenState(fresh).ok, true);
  const e = await stopOf(push(hubWith(diffOf('a.md', ['+the acme plan'])), fresh));
  assert.match(e.sendBack, /"acme"/);
});

test('outbound-screen-approval-is-bound-to-the-changed-lines', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', title: 't', source: 'local', intent: 'open' });
  let diff = diffOf('deploy/a.conf', ['+a = 1']);
  const hub = { ...hubWith(''), diff: async () => diff };
  const { code } = wire({ github: hub }, { protected: ['deploy/**'] }, db);
  const runbook = { id: 'ship', steps: [{ id: 'push', kind: 'code', run: 'github.push', with: { branch: 'of/T-1' } }] };
  const go = run => runJob(db, { run, runbook, ticket: { id: 'T-1' }, code });
  // The stop is a typed question that carries the key of its lines.
  const r1 = await go('r1');
  assert.equal(r1.state, 'waiting');
  const q1 = db.entries('T-1', 'question').at(-1);
  assert.match(q1.body.screen, /^[0-9a-f]{64}$/);
  answer(db, 'T-1', { round: q1.round, choice: 'Send them' });
  assert.equal((await go('r1')).state, 'done');
  assert.deepEqual(hub.pushed, ['of/T-1']);
  // The same lines on a later run need no new approval; a changed line does.
  assert.equal((await go('r2')).state, 'done');
  diff = diffOf('deploy/a.conf', ['+a = 2']);
  assert.equal((await go('r3')).state, 'waiting');
  const q2 = db.entries('T-1', 'question').at(-1);
  assert.notEqual(q2.body.screen, q1.body.screen);
  // Stop ends the push with a refusal and its reason.
  answer(db, 'T-1', { round: q2.round, choice: 'Stop' });
  const r3 = await go('r3');
  assert.equal(r3.state, 'failed');
  assert.equal(r3.kind, 'refused');
  assert.match(r3.error, /protected \(1 line\); the owner refused/);
  assert.equal(hub.pushed.length, 2);
  // Take them out also ends the push, and tells the agent to take the lines out and send again.
  diff = diffOf('deploy/a.conf', ['+a = 3']);
  assert.equal((await go('r4')).state, 'waiting');
  answer(db, 'T-1', { round: db.entries('T-1', 'question').at(-1).round, choice: 'Take them out' });
  const r4 = await go('r4');
  assert.equal(r4.kind, 'refused');
  assert.match(r4.error, /remove the stopped lines/);
  assert.equal(hub.pushed.length, 2);
});

test('outbound-screen-github-adapter-reads-the-diff-and-known-hosts', async () => {
  const root = dir(), remote = join(root, 'remote.git'), repo = join(root, 'repo');
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'init.defaultBranch=main', ...a], { stdio: 'pipe' });
  g('init', '-q', '--bare', remote);
  g('clone', '-q', remote, repo);
  writeFileSync(join(repo, 'a.js'), 'fetch("https://old.example.org")\n');
  g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'base'); g('-C', repo, 'push', '-q', 'origin', 'HEAD:main');
  g('-C', repo, 'remote', 'set-head', 'origin', 'main');
  g('-C', repo, 'checkout', '-qb', 'of/T-1');
  writeFileSync(join(repo, 'b.js'), 'fetch("https://new.example.net")\n');
  g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'work');
  const hub = github({ cwd: repo, run: exec, guard: { before: async () => {}, exhausted() {} } });
  const diff = await hub.diff({ branch: 'of/T-1' });
  assert.match(diff, /\+\+\+ b\/b\.js\n@@ .* @@\n\+fetch\("https:\/\/new\.example\.net"\)/);
  assert.equal(await hub.named('old.example.org', {}), true);
  assert.equal(await hub.named('new.example.net', {}), false);
  rmSync(root, { recursive: true, force: true });
});

test('outbound-screen-history-names-each-commit-with-a-private-word', () => {
  const root = dir(), repo = join(root, 'repo');
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-C', repo, ...a], { stdio: 'pipe' }).toString().trim();
  execFileSync('git', ['init', '-q', repo]);
  const commit = (file, text, msg) => { writeFileSync(join(repo, file), text); g('add', '.'); g('commit', '-qm', msg); return g('rev-parse', 'HEAD'); };
  const clean = commit('a.md', 'plain\n', 'start');
  const inLine = commit('a.md', 'plain\nthe secret project\n', 'more');
  const inMsg = commit('b.md', 'x\n', 'for the Secret Project');
  const inName = commit('secret-project.md', 'x\n', 'notes');
  writeFileSync(join(root, 'outcome-factory.json'), JSON.stringify({ screen: { wordsFile: 'words.txt' } }));
  writeFileSync(join(root, 'words.txt'), 'secret.?project\n');
  const cli = () => { try { return { code: 0, out: execFileSync('node', [join(import.meta.dirname, '../bin/of.mjs'), 'screen', 'history', repo, '--config', join(root, 'outcome-factory.json')]).toString() }; }
    catch (e) { return { code: e.status, out: `${e.stdout}${e.stderr}` }; } };
  const r = cli();
  assert.equal(r.code, 1);
  assert.match(r.out, new RegExp(`${inLine}: a private word in the added lines`));
  assert.match(r.out, new RegExp(`${inMsg}: a private word in the message`));
  assert.match(r.out, new RegExp(`${inName}: a private word in the file names`));
  assert.doesNotMatch(r.out, new RegExp(clean));
  assert.doesNotMatch(r.out, /secret.?project/i);
  // Its sources are read beside the config: one changed after the list makes it stale, and it refuses.
  writeFileSync(join(root, 'outcome-factory.json'), JSON.stringify({ screen: { wordsFile: 'words.txt', wordsSources: ['source.txt'] } }));
  writeFileSync(join(root, 'source.txt'), 'x');
  utimesSync(join(root, 'words.txt'), 1000, 1000);
  const stale = cli();
  assert.notEqual(stale.code, 0);
  assert.match(stale.out, /private word list is stale/);
  // No word list: it refuses rather than call the history clean.
  writeFileSync(join(root, 'outcome-factory.json'), '{}');
  const none = cli();
  assert.notEqual(none.code, 0);
  assert.match(none.out, /no private word list/);
  rmSync(root, { recursive: true, force: true });
});

test('outbound-screen-a-typed-approval-clears-the-stop', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', title: 't', source: 'local', intent: 'open' });
  const hub = { ...hubWith(''), diff: async () => diffOf('deploy/a.conf', ['+a = 1']) };
  const { code } = wire({ github: hub }, { protected: ['deploy/**'] }, db);
  const runbook = { id: 'ship', steps: [{ id: 'push', kind: 'code', run: 'github.push', with: { branch: 'of/T-1' } }] };
  const go = run => runJob(db, { run, runbook, ticket: { id: 'T-1' }, code });
  assert.equal((await go('r1')).state, 'waiting');
  await takeNote(db, 'T-1', { id: 'n1', text: 'Send them' });
  assert.equal((await go('r1')).state, 'done');
  assert.deepEqual(hub.pushed, ['of/T-1']);
  // Words near the choice are no approval: only the exact choice clears the stop, and any other answer refuses.
  db.upsertTicket({ id: 'T-2', title: 't', source: 'local', intent: 'open' });
  const go2 = run => runJob(db, { run, runbook: { id: 'ship', steps: [{ id: 'push', kind: 'code', run: 'github.push', with: { branch: 'of/T-2' } }] }, ticket: { id: 'T-2' }, code });
  assert.equal((await go2('r2')).state, 'waiting');
  await takeNote(db, 'T-2', { id: 'n2', text: 'yes, approved' });
  assert.equal((await go2('r2')).state, 'failed');
  assert.deepEqual(hub.pushed, ['of/T-1'], 'nothing more was pushed');
});

test('outbound-screen-sees-a-rename-a-mode-change-and-a-binary-by-path', async () => {
  const rename = 'diff --git a/README.md b/.github/workflows/ci.yml\nsimilarity index 100%\nrename from README.md\nrename to .github/workflows/ci.yml\n';
  const mode = 'diff --git a/.github/run.sh b/.github/run.sh\nold mode 100644\nnew mode 100755\n';
  const binary = 'diff --git a/.github/x.bin b/.github/x.bin\nBinary files a/.github/x.bin and b/.github/x.bin differ\n';
  for (const d of [rename, mode, binary]) {
    const stops = await screenDiff(d, { protected: ['.github/**'] });
    assert.deepEqual(stops.map(s => s.rule), ['protected']);
  }
  // A rename out of a protected path counts by its old path; a rename onto a private word counts by its new path.
  const out = 'diff --git a/.github/ci.yml b/docs/ci.yml\nsimilarity index 100%\nrename from .github/ci.yml\nrename to docs/ci.yml\n';
  assert.equal((await screenDiff(out, { protected: ['.github/**'] })).length, 1);
  const word = 'diff --git a/a.md b/secret-project.md\nsimilarity index 100%\nrename from a.md\nrename to secret-project.md\n';
  assert.deepEqual((await screenDiff(word, { words: [/secret.?project/i, /zoë/i] })).map(s => s.rule), ['private-words']);
  // A change outside the protected paths is clean.
  assert.deepEqual(await screenDiff('diff --git a/a.md b/b.md\nsimilarity index 100%\nrename from a.md\nrename to b.md\n', { protected: ['.github/**'] }), []);
});

test('outbound-screen-the-git-adapter-diff-carries-a-pure-rename-into-a-protected-path', async () => {
  const root = dir(), remote = join(root, 'remote.git'), repo = join(root, 'repo');
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'init.defaultBranch=main', ...a], { stdio: 'pipe' });
  g('init', '-q', '--bare', remote);
  g('clone', '-q', remote, repo);
  writeFileSync(join(repo, 'README.md'), 'hello world, a file long enough to be a rename\n');
  g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'base'); g('-C', repo, 'push', '-q', 'origin', 'HEAD:main');
  g('-C', repo, 'remote', 'set-head', 'origin', 'main');
  g('-C', repo, 'checkout', '-qb', 'of/T-1');
  g('-C', repo, 'config', 'diff.renames', 'false'); // the install's own setting must not hide a rename
  mkdirSync(join(repo, '.github'));
  g('-C', repo, 'mv', 'README.md', '.github/ci.yml'); g('-C', repo, 'commit', '-qm', 'move');
  const hub = github({ cwd: repo, run: exec, guard: { before: async () => {}, exhausted() {} } });
  const pushed = [];
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', title: 't', source: 'local', intent: 'open' });
  const adapters = screened({ github: { ...hub, push: async a => pushed.push(a.branch) } }, { screen: { protected: ['.github/**'] }, db });
  const e = await stopOf(adapters.github.push({ branch: 'of/T-1', ticket: 'T-1' }));
  assert.equal(e.blocked, true);
  assert.match(e.question.body, /protected/);
  assert.deepEqual(pushed, []);
  rmSync(root, { recursive: true, force: true });
});

test('outbound-screen-wraps-every-outbound-method-once', async () => {
  const words = wordsFile('secret project');
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', title: 't', source: 'local', intent: 'open' });
  const sent = [];
  const out = screened({
    tracker: { comment: async (id, t) => sent.push(['comment', t]) }, chat: { post: async t => sent.push(['chat', t]) },
    github: { openPr: async () => 'u', release: async a => sent.push(['release', a.notes]) },
  }, { screen: { wordsFile: words }, db });
  // A comment and a reply on a ticket, and a release note, are written again with a generic phrase; a chat post has no ticket and refuses.
  await out.tracker.comment('T-1', 'the Secret Project');
  assert.deepEqual(sent.splice(0), [['comment', 'the a private repository']]);
  // A public release or pull request is written again with a generic phrase instead of stopping.
  await out.github.release({ tag: 'v1', notes: 'the secret project', ticket: 'T-1' });
  assert.deepEqual(sent.splice(0), [['release', 'the a private repository']]);
  assert.match((await stopOf(out.github.openPr({ branch: 'of/secret project', title: 'x', body: 'y', ticket: 'T-1' }))).sendBack, /branch name/);
  assert.equal((await stopOf(out.chat.post('the secret project'))).kind, 'refused');
  await replyJob(db, 'T-1', { id: 'n1', text: 'why?' }, { agent: { reply: async () => 'it is the Secret Project' }, tracker: out.tracker });
  assert.ok(sent.length && sent.every(([, t]) => !/secret project/i.test(t)), JSON.stringify(sent));
  assert.equal(db.entries('T-1', 'question').length, 0);
  sent.splice(0);
  await out.tracker.comment('T-1', 'plain'); await out.chat.post('plain');
  assert.deepEqual(sent, [['comment', 'plain'], ['chat', 'plain']]);
});

test('outbound-screen-state-says-whether-private-words-are-screened', () => {
  assert.match(screenState({}).detail, /no private word list set/);
  assert.match(screenState({ wordsFile: wordsFile('a', 'b') }).detail, /2 private word patterns/);
  const bad = screenState({ wordsFile: join(dir(), 'gone.txt') });
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /cannot be read/);
});

test('outbound-screen-the-stop-comment-of-the-tracker-push-is-screened', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build', intent: 'cancelled' });
  const sent = [];
  const fetchImpl = async (u, init) => {
    const b = JSON.parse(init.body);
    if (/commentCreate/.test(b.query)) sent.push(b.variables.b);
    const data = /commentCreate/.test(b.query) ? { commentCreate: { success: true } } : /workflowStates/.test(b.query) ? { workflowStates: { nodes: [] } } : {};
    return new Response(JSON.stringify({ data }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000' }) });
  };
  const out = screened({ tracker: linear({ apiKey: 'k', team: 'T', fetchImpl, pushFrom: 'start', states: { out: { stopped: null } } }) }, { screen: { wordsFile: wordsFile('secret project') }, db });
  db.addEntry({ ticket: 'T-1', kind: 'finding', body: { kind: 'fatal', error: 'ENOENT the Secret Project file' }, key: 'f1' });
  db.addEntry({ ticket: 'T-1', kind: 'stage', body: { stage: 'stopped' }, key: 'stage:T-1:stopped:1' });
  await out.tracker.push(db);
  assert.ok(sent.length && sent.every(t => !/secret project/i.test(t)), JSON.stringify(sent));
});

test('outbound-screen-reads-every-commit-that-leaves-not-only-the-net-diff', async () => {
  const root = dir(), remote = join(root, 'remote.git'), repo = join(root, 'repo');
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'init.defaultBranch=main', ...a], { stdio: 'pipe' });
  g('init', '-q', '--bare', remote);
  g('clone', '-q', remote, repo);
  writeFileSync(join(repo, 'a.js'), 'x\n');
  g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'base'); g('-C', repo, 'push', '-q', 'origin', 'HEAD:main');
  g('-C', repo, 'remote', 'set-head', 'origin', 'main');
  g('-C', repo, 'checkout', '-qb', 'of/T-1');
  const hub = github({ cwd: repo, run: exec, guard: { before: async () => {}, exhausted() {} } });
  const pushed = [];
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', title: 't', source: 'local', intent: 'open' });
  const adapters = screened({ github: { ...hub, push: async a => pushed.push(a.branch) } }, { screen: { wordsFile: wordsFile('secret project') }, db });
  // A line added and removed again: the net diff is empty, but the first commit leaves with the branch.
  writeFileSync(join(repo, 'n.txt'), 'the secret project\n'); g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'add');
  g('-C', repo, 'rm', '-q', 'n.txt'); g('-C', repo, 'commit', '-qm', 'tidy');
  assert.ok((await stopOf(adapters.github.push({ branch: 'of/T-1', ticket: 'T-1' }))).sendBack);
  // A commit message leaves too.
  g('-C', repo, 'reset', '-q', '--hard', 'origin/main');
  writeFileSync(join(repo, 'm.txt'), 'ok\n'); g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'for the Secret Project');
  assert.match((await stopOf(adapters.github.push({ branch: 'of/T-1', ticket: 'T-1' }))).sendBack, /message: "Secret Project"/);
  assert.deepEqual(pushed, []);
  rmSync(root, { recursive: true, force: true });
});

// What a push sends, read through the real adapter: each way a word could hide from the diff.
const hides = {
  'a commit message that imitates a diff header': (repo, w, g) => { writeFileSync(join(repo, 'q.txt'), '1\n'); g('add', '.'); g('commit', '-qm', 'diff --git a/q b/q\nthe secret project'); },
  'a branch that marks files as not diffable': (repo, w, g) => { writeFileSync(join(repo, '.gitattributes'), '* -diff\n'); writeFileSync(join(repo, 's.txt'), 'the secret project\n'); g('add', '.'); g('commit', '-qm', 'y'); },
  'a text with a null byte (a binary file)': (repo, w, g) => { writeFileSync(join(repo, 'b.bin'), Buffer.from('\0the secret project\0')); g('add', '.'); g('commit', '-qm', 'y'); },
  'a change made only in a merge commit': (repo, w, g) => {
    g('checkout', '-qb', 'side', 'main'); writeFileSync(join(repo, 's1.txt'), '1\n'); g('add', '.'); g('commit', '-qm', 's');
    g('checkout', '-q', 'of/T-1'); writeFileSync(join(repo, 'm.txt'), '1\n'); g('add', '.'); g('commit', '-qm', 'm');
    g('merge', '--no-ff', '--no-commit', '-q', 'side'); writeFileSync(join(repo, 'evil.txt'), 'the secret project\n'); g('add', '.'); g('commit', '-qm', 'merge');
  },
  'a path with a non-ASCII name': (repo, w, g) => { writeFileSync(join(repo, 'zoë-client.txt'), '1\n'); g('add', '.'); g('commit', '-qm', 'x'); },
  'a symlink whose target holds the word': (repo, w, g) => { symlinkSync('the secret project', join(repo, 'l')); g('add', '.'); g('commit', '-qm', 'x'); },
  'a text file with a text conversion driver': (repo, w, g) => { writeFileSync(join(repo, '.gitattributes'), '* diff=hide\n'); g('config', 'diff.hide.textconv', 'echo clean #'); writeFileSync(join(repo, 't.txt'), 'the secret project\n'); g('add', '.'); g('commit', '-qm', 'y'); },
  'a commit message with a control character that ends a marker': (repo, w, g) => { writeFileSync(join(repo, 'q.txt'), '1\n'); g('add', '.'); g('commit', '-qm', 'a\n\u0001diff --git a/q b/q\nthe secret project'); },
};
for (const [name, make] of Object.entries(hides)) {
  test(`outbound-screen-sees-${name.replaceAll(' ', '-')}`, async () => {
    const root = dir(), remote = join(root, 'remote.git'), repo = join(root, 'repo');
    const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'init.defaultBranch=main', '-C', repo, ...a], { stdio: 'pipe' }).toString();
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]); execFileSync('git', ['clone', '-q', remote, repo], { stdio: 'pipe' });
    writeFileSync(join(repo, 'a.js'), 'x\n');
    g('add', '.'); g('commit', '-qm', 'base'); g('branch', '-M', 'main'); g('push', '-q', 'origin', 'main'); g('remote', 'set-head', 'origin', 'main');
    g('checkout', '-qb', 'of/T-1');
    make(repo, root, g);
    const pushed = [], db = open(':memory:');
    db.upsertTicket({ id: 'T-1', title: 't', source: 'local', intent: 'open' });
    const hub = github({ cwd: repo, run: exec, guard: { before: async () => {}, exhausted() {} } });
    const adapters = screened({ github: { ...hub, push: async a => pushed.push(a.branch) } }, { screen: { wordsFile: wordsFile('secret.?project', 'zoë') }, db });
    assert.ok((await stopOf(adapters.github.push({ branch: 'of/T-1', ticket: 'T-1' }))).sendBack);
    assert.deepEqual(pushed, []);
    // The history screen reads the same text.
    const hits = await screenHistory(repo, [/secret.?project/i, /zoë/i], exec);
    assert.ok(hits.length > 0, 'the history screen saw it too');
    rmSync(root, { recursive: true, force: true });
  });
}

test('outbound-screen-a-private-address-on-the-word-list-stops, in every form', async () => {
  const stops = async (text, words = [/evil\.example|203\.0\.113\.5/i]) => (await screenDiff(diffOf('a.js', [`+${text}`]), { words })).map(s => s.rule);
  for (const text of ['fetch("https://noreply@evil.example/x")', 'get http://203.0.113.5/x', 'clone ssh://noreply@evil.example/x', 'git remote add o noreply@evil.example:o/r.git'])
    assert.deepEqual(await stops(text), ['private-words'], text);
  // An address that is not on the list passes, however new.
  for (const text of ['get https://[2001:db8::1]/x', 'fetch("https://cdn.example.net/a.js")']) assert.deepEqual(await stops(text), [], text);
});

test('outbound-screen-posts-its-status-after-a-clean-push', async () => {
  const posted = [];
  const hub = { ...hubWith(diffOf('a.js', ['+const a = 1'])), status: async a => { posted.push(a); } };
  await push(hub, { status: 'public-scan', wordsFile: wordsFile('secretname') });
  assert.deepEqual(hub.pushed, ['of/T-1']);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].context, 'public-scan');
  assert.equal(posted[0].branch, 'of/T-1');
  assert.equal(posted[0].state, 'success');
  // A screen stop posts nothing; an install with no status context posts nothing.
  const stopped = { ...hubWith(diffOf('a.js', ['+secretname here'])), status: async a => { posted.push(a); } };
  await stopOf(push(stopped, { status: 'public-scan', wordsFile: wordsFile('secretname') }));
  await push({ ...hubWith(diffOf('a.js', ['+b'])), status: async a => { posted.push(a); } }, {});
  assert.equal(posted.length, 1);
});

test('outbound-screen-posts-its-status-on-an-open-pull-request-it-did-not-push', async () => {
  const posted = [], fetched = [];
  const heads = [
    { number: 1, branch: 'desk/a', commit: 'a'.repeat(40), base: 'main', contexts: ['ci'] },
    { number: 2, branch: 'desk/b', commit: 'b'.repeat(40), base: 'main', contexts: [] },
    { number: 3, branch: 'of/T-1', commit: 'c'.repeat(40), base: 'main', contexts: ['public-scan'] },
  ];
  const diffs = { ['a'.repeat(40)]: diffOf('a.js', ['+const a = 1']), ['b'.repeat(40)]: diffOf('b.js', ['+secretname here']) };
  const hub = { slug: 'o/r', prHeads: async () => heads, fetchPr: async n => fetched.push(n), diff: async a => diffs[a.commit], status: async a => posted.push(a) };
  const { screenOpen } = screened({ github: hub }, { screen: { status: 'public-scan', wordsFile: wordsFile('secretname') } });
  assert.deepEqual(await screenOpen(), [{ repo: 'o/r', number: 1, clean: true }, { repo: 'o/r', number: 2, clean: false }]);
  assert.deepEqual(fetched, [1, 2]);
  assert.deepEqual(posted.map(p => [p.commit, p.context, p.state]), [['a'.repeat(40), 'public-scan', 'success'], ['b'.repeat(40), 'public-scan', 'failure']]);
  assert.doesNotMatch(posted[1].description, /secretname/);
  // An install with no status context has no sweep.
  assert.equal(screened({ github: hub }, { screen: {} }).screenOpen, undefined);
});

test('outbound-screen-tracker-false-skips-the-word-check-on-tracker-comments', async () => {
  const words = wordsFile('secret project');
  const run = screen => {
    const posted = [], db = open(':memory:');
    db.upsertTicket({ id: 'T-1', title: 't', source: 'local', intent: 'open' });
    const t = screened({ tracker: { comment: async (id, text) => posted.push(text) } }, { screen, db }).tracker;
    return { go: () => t.comment('T-1', 'did the secret project', 'k'), posted };
  };
  const on = run({ wordsFile: words });
  await on.go();
  assert.deepEqual(on.posted, ['did the a private repository']);
  const off = run({ wordsFile: words, tracker: false });
  await off.go();
  assert.equal(off.posted.length, 1);
});

test('outbound-screen-private-word-question-names-the-word-it-found', async () => {
  const { found } = await import('../src/screen.mjs');
  assert.deepEqual(found([/secretname/i], 'see SecretName and secretname here'), ['SecretName', 'secretname']);
  assert.deepEqual(found([/nope/i], 'clean text'), []);
});

test('a database an older build took to schema 36 opens, keeps its columns and rows, and its questions keep their views', async () => {
  const file = join(dir(), 'old.db');
  const db = open(file);
  db.upsertTicket({ id: 'A-1', title: 'kept', source: 'local', intent: 'open' });
  db.setQuestionView('A-1', 1, { text: 'plain' });
  db.close();
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`UPDATE meta SET value='36' WHERE key='version'; ALTER TABLE tickets ADD COLUMN paused INTEGER NOT NULL DEFAULT 0`); // that build's paused flag
  raw.close();
  const again = open(file);
  assert.equal(again.ticket('A-1').title, 'kept');
  assert.deepEqual(again.questionView('A-1', 1), { text: 'plain' });
  assert.equal(again.upsertTicket({ id: 'A-1', source: 'local', signed: true }).signed, true);
  assert.equal(again.raw.prepare('PRAGMA table_info(tickets)').all().some(c => c.name === 'paused'), false);
  again.close();
});
