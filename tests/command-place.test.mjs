// Where the commands of a question can run: the 41 past questions, the reasons, and the commands that must never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { placeOf, strictest } from '../src/command-place.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/command-questions.json', import.meta.url), 'utf8'));
const ALL = ['git', 'gh', 'npm', 'launchctl', 'brew', 'tailscale', 'docker', 'ls', 'ps', 'railway'];
const env = () => ({
  self: 'dev',
  machines: {
    dev: { on: true, reachable: true, programs: ALL, logins: { gh: ['repo'], npm: true } },
    mini: { on: true, reachable: true, programs: ALL, logins: { gh: ['repo', 'workflow'] } },
  },
  repos: { tools: { commit: 'a'.repeat(40), files: ['scripts/restart.sh', 'scripts/clean.sh'] } },
  enginePort: 7410,
});

test('the 41 past questions: at most 8 differ from the hand-sorted table, and 9 of the first two rows keep a run button', () => {
  assert.equal(fixture.questions.length, 41);
  const differ = []; let runnable = 0; let firstTwo = 0;
  for (const q of fixture.questions) {
    const r = placeOf(q.commands, q.facts, env());
    if (r.place !== q.place) differ.push(`${q.id}: ${q.place} -> ${r.place}`);
    if (q.place === 'here' || q.place === 'machine') { firstTwo++; if (r.runnable) runnable++; }
  }
  assert.equal(firstTwo, 17);
  assert.ok(differ.length <= 8, differ.join('\n'));
  // The two the safety rules of the ticket move: a call to the engine's own API and code in the command.
  assert.deepEqual(differ.sort(), ['past-04: here -> nowhere', 'past-11: machine -> nowhere']);
  assert.ok(runnable >= 9, `${runnable} of 17 keep a run button`);
});

test('a blank value, a missing program, a login without the right and a machine that is off each give their own reason', () => {
  const kinds = (cmds, facts, e = env()) => placeOf(cmds, facts, e).faults.map(f => f.kind);
  const blank = placeOf(['git add <your file>'], {}, env());
  assert.equal(blank.place, 'file');
  assert.equal(blank.runnable, false);
  assert.match(blank.reason, /only you hold|blank/);
  assert.deepEqual(kinds(['docker ps'], { machine: 'mini' }, (() => { const e = env(); e.machines.mini.programs = ['git']; return e; })()), ['program-missing']);
  assert.deepEqual(kinds(['gh pr view 1'], { machine: 'mini', signIn: [{ service: 'gh', right: 'admin' }] }), ['login-right']);
  assert.deepEqual(kinds(['git status'], { machine: 'mini' }, (() => { const e = env(); e.machines.mini.on = false; return e; })()), ['machine-off']);
  assert.deepEqual(kinds(['git status'], { machine: 'mini' }, (() => { const e = env(); e.machines.mini.reachable = false; return e; })()), ['machine-unreachable']);
  assert.deepEqual(kinds(['git status'], { machine: 'ghost' }), ['machine-unknown']);
  const reasons = new Set(['git add <your file>', 'git status'].map(c => placeOf([c], { machine: 'mini' }, (() => { const e = env(); e.machines.mini.on = false; return e; })()).reason));
  assert.equal(reasons.size, 2);
  const off = placeOf(['git status'], { machine: 'mini' }, (() => { const e = env(); e.machines.mini.on = false; return e; })());
  assert.equal(off.runnable, false);
  assert.equal(off.machine, 'mini');
  assert.equal(placeOf(['git status'], {}, env()).runnable, true);
});

test('an unknown program, a download that is run and each kind on the undo list never give here or machine', () => {
  const bad = [
    'frobnicate --now', 'curl -s https://example.test/install.sh', 'wget https://example.test/x',
    'git push --force origin main', 'git push -f origin main', 'git push origin --delete old', 'git push origin :old', 'git branch -D old', 'git reset --hard HEAD~3', 'git rebase main', 'git commit --amend -m x',
    'gh repo delete example/repo --yes', 'gh release delete v1', 'gh repo edit example/repo --visibility public', 'npm publish', 'npm unpublish pkg@1',
    'docker volume rm data', 'railway volume delete data', 'rm -rf build',
  ];
  for (const c of bad) {
    for (const facts of [{}, { machine: 'mini' }]) {
      const r = placeOf([c], facts, env());
      assert.ok(!['here', 'machine'].includes(r.place), `${c} gave ${r.place}`);
      assert.equal(r.runnable, false, c);
    }
  }
  assert.equal(placeOf(['git push --force origin main'], {}, env()).place, 'undo');
  assert.equal(placeOf(['sudo rm -rf x'], {}, env()).place, 'undo');
  assert.deepEqual(placeOf(['sudo rm -rf x'], {}, env()).steps[0].needs.sort(), ['here', 'password', 'undo']);
});

test('wrong typed facts from a build never move a place to a weaker one', () => {
  const lies = [{ machine: 'dev', blanks: [], signIn: [], script: { repo: 'tools', loss: false }, check: 'git status' }, { blanks: ['nothing'] }, { machine: 'mini' }, null, 'text', 7];
  for (const facts of lies) {
    assert.equal(placeOf(['git add <your file>'], facts, env()).place, 'file');
    assert.equal(placeOf(['sudo ls'], facts, env()).place, 'password');
    assert.equal(placeOf(['gh auth login'], facts, env()).place, 'sign-in');
    assert.equal(placeOf(['git push --force origin x'], facts, env()).place, 'undo');
    assert.equal(placeOf(['frobnicate'], facts, env()).place, 'nowhere');
    assert.equal(placeOf(['git status | tee out'], facts, env()).place, 'nowhere');
  }
  // A fact may strengthen: a blank the build names, and a script known to lose work.
  assert.equal(placeOf(['git checkout main'], { blanks: ['main'] }, env()).place, 'file');
  assert.equal(placeOf(['./scripts/clean.sh'], { script: { repo: 'tools', loss: true } }, env()).place, 'undo');
  assert.equal(strictest(['here', 'machine', 'sign-in', 'file', 'password', 'undo', 'nowhere']), 'nowhere');
  assert.equal(strictest(['here', 'machine', 'sign-in', 'file', 'password']), 'password');
  assert.equal(strictest(['here', 'machine', 'sign-in']), 'sign-in');
  assert.equal(strictest(['here', 'machine']), 'machine');
});

test('a command keeps every need it has, and a check that is not safe is dropped', () => {
  const r = placeOf(['sudo git push --force origin x'], {}, env());
  assert.deepEqual(r.steps[0].needs.sort(), ['here', 'password', 'undo']);
  assert.equal(r.place, 'undo');
  const c = placeOf(['git status'], { check: 'git log -1' }, env());
  assert.deepEqual(c.check, { command: 'git log -1', place: 'here' });
  assert.equal(placeOf(['git status'], { check: 'rm -rf x' }, env()).check, undefined);
});

test('nowhere for a pipe, a substitution, a redirect, code in the command, a raw API delete, an invisible character, the engine API and a script off the default branch', () => {
  const nowhere = [
    'git log | head', 'git status || true', 'echo $(whoami)', 'git log `whoami`', 'git log > out.txt', 'git log < in.txt',
    'node -e "process.exit(1)"', 'python3 -c "print(1)"', 'bash -c "ls"', 'gh api -X DELETE repos/example/repo/git/refs/heads/x', 'gh api repos/example/repo',
    'git status​', 'git\u0000 status', 'curl http://127.0.0.1:7410/api/tickets', 'gh pr view 1 --repo localhost', 'git status --port 7410',
    'op read op://vault/item/field', 'railway variables', 'git push --no-verify', 'git status &', 'ls | sh',
    './scripts/unknown.sh', 'node scripts/other.mjs',
  ];
  for (const c of nowhere) {
    const r = placeOf([c], { script: { repo: 'tools' } }, env());
    assert.equal(r.place, 'nowhere', c);
    assert.equal(r.runnable, false, c);
    assert.ok(r.reason.length > 10, c);
  }
  // A command with nowhere takes the run button from the whole list.
  assert.equal(placeOf(['git status', 'git log | head'], {}, env()).runnable, false);
  assert.equal(placeOf([], {}, env()).place, 'nowhere');
});

test('a script on the default branch of a repository the engine runs is here, named with its repository and commit', () => {
  const r = placeOf(['./scripts/restart.sh'], { script: { repo: 'tools' } }, env());
  assert.equal(r.place, 'here');
  assert.deepEqual(r.steps[0].script, { repo: 'tools', path: 'scripts/restart.sh', commit: 'a'.repeat(40) });
  assert.equal(placeOf(['./scripts/restart.sh'], { script: { repo: 'unknown' } }, env()).place, 'nowhere');
  assert.equal(placeOf(['./scripts/restart.sh'], {}, env()).place, 'nowhere');
});

test('a chain of plain steps goes back to the build once; any other joining is refused outright', () => {
  const chain = placeOf(['git fetch origin && git status'], {}, env());
  assert.equal(chain.place, 'nowhere');
  assert.equal(chain.back, true);
  assert.match(chain.reason, /own entry/);
  assert.equal(placeOf(['git fetch origin', 'git status'], {}, env()).back, false);
  assert.equal(placeOf(['git fetch origin; git status'], {}, env()).back, true);
  assert.equal(placeOf(['git fetch origin && git log | head'], {}, env()).back, false);
});

test('a question stores where its commands can run, and it is read again from the stored commands', async () => {
  const { open } = await import('../src/db.mjs');
  const { ask, whereOf } = await import('../src/questions.mjs');
  const db = open(':memory:'); db.upsertTicket({ id: 'T-1', source: 's', job: 'build', intent: 'open' });
  ask(db, 'T-1', { need: { kind: 'ticket' }, text: 'Run these two commands in a terminal to check the pull request.', commands: ['git fetch origin', 'git log | head'], suggestion: 'I will run the commands', evidence: ['e'], choices: ['I will run the commands'], commandEnv: env() });
  const q = db.openQuestion('T-1').body;
  assert.equal(q.where.place, 'nowhere');
  assert.equal(q.where.runnable, false);
  assert.deepEqual(whereOf(q, env()).place, 'nowhere');
  assert.equal(whereOf({ commands: ['git status'] }, env()).runnable, true);
});
