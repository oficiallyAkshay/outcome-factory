// What the remote-slots tests share: the throwaway repositories, the made-up job runner and the rigs that drive the engine against it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../../src/db.mjs';
import { cliAgent } from '../../adapters/agent/cli.mjs';
import { PLACE } from '../../adapters/agent/remote.mjs';
import { otherBranchPush } from '../../cell/client.mjs';

export const tmp = () => mkdtempSync(join(tmpdir(), 'of-remote-test-'));
export const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'); // a picture's first bytes: enough to keep
export const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
// The job client's own brief check (cell/client.mjs), the real one: a job may push only its own branch, so a `git push` command in the
// brief to any other branch refuses the whole job before it starts (exit 2). The fake runner below asks it too.
const CLIENT = new URL('../../cell/client.mjs', import.meta.url).href;
export const until = async (ok, ms = 8000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise(r => setTimeout(r, 25)); return ok(); };
// A job runner with the shape the engine asks for. FAKE_MODE: ok (works in a clone of FAKE_ORIGIN and pushes the branch),
// unpushed, unnamed and none (it does not push: see below), limit and saved (it is stopped at its limit: see below), late and lateTop (it finishes after its saver ran: see below), moved, clash and refused (the branch moves while it works: see below), rewrote (it rewrites the branch: see below), busy (exit 3, nothing taken), fail (exit 1),
// closed, unreachable and rejected (the live job runner's words, 2026-12-22, its name made up: its service port refuses the connection,
// exit 3; its service address does not answer, exit 5; its service refuses a repository it does not hold, exit 1), laneOnly (exit 7 with its lane line alone), hang (takes the job and never answers),
// shots (it also pushes two pictures as the note tells). With --steps it says two step lines in a real runner's form ('[runner] step <text>'), the second with FAKE_STEP_TEXT. Like a real one it refuses a brief that names a push to another branch (exit 2), and each flag FAKE_UNKNOWN names as an unknown argument (exit 2). `cancel <id>` writes FAKE_LOG.
function fakeRunner(dir) {
  const file = join(dir, 'runner.mjs');
  writeFileSync(file, `import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const [verb, ...rest] = process.argv.slice(2), e = process.env, log = l => appendFileSync(e.FAKE_LOG, l + '\\n');
if (verb === 'cancel') { log('cancel ' + rest[0]); await new Promise(r => setTimeout(r, Number(e.FAKE_CANCEL_MS ?? 0))); process.exit(0); }
if (verb === 'status') { log('status ' + rest[0]); if (e.FAKE_RUNNING) { process.stdout.write('job ' + rest[0] + ' running\\n'); process.exit(0); } process.exit(1); }
const arg = n => rest[rest.indexOf(n) + 1];
const prompt = readFileSync(0, 'utf8');
const unknown = (e.FAKE_UNKNOWN ?? '').split(' ').find(f => f && rest.includes(f));
if (unknown) { log('unknown ' + unknown); process.stderr.write('[runner] unknown argument ' + unknown + '\\n'); process.exit(2); }
const { otherBranchPush } = await import(${JSON.stringify(CLIENT)});
const other = arg('--branch') ? otherBranchPush(prompt, arg('--branch')) : null;
if (other) { log('refused ' + other); process.stderr.write('usage: ' + other + '\\n'); process.exit(2); }
log('run ' + JSON.stringify({ repo: arg('--repo'), branch: arg('--branch'), timeout: arg('--timeout'), mode: arg('--permission-mode'), model: rest.includes('--model') ? arg('--model') : null, caller: rest.includes('--caller') ? arg('--caller') : null, cwd: process.cwd(), tag: e.OF_JOB_TAG ?? null, told: /another machine/.test(prompt), steps: rest.includes('--steps') }));
const again = /ended done with no "commit" field/.test(prompt);
if (again) log('again');
if (e.FAKE_MODE === 'usage') { process.stderr.write('[runner] branch has not been pushed; push it first\\nusage: runner run\\n'); process.exit(2); }
if (e.FAKE_MODE === 'busy') { process.stderr.write('[runner] lane=none reason=no account has room\\n'); process.exit(3); }
if (e.FAKE_MODE === 'no-service') { process.stderr.write('[runner] lane=none reason=credit: a judgment job without --text-only keeps its pool tools; pool: a --repo job runs only through the job service, which this machine does not reach\\n'); process.exit(3); }
if (e.FAKE_MODE === 'closed') { process.stderr.write('(node:4242) [UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental, expect them to change at any time.\\n(Use \`node --trace-warnings ...\` to show where the warning was created)\\n[runner] lane=none reason=credit: a judgment job without --text-only keeps its pool tools; pool: this machine sends pool jobs to the job service; remote service: unavailable (the job service is unreachable (ECONNREFUSED))\\n'); process.exit(3); }
if (e.FAKE_MODE === 'unreachable') { process.stderr.write('[runner] lane=remote account=service model=default cost=not reported\\n[runner] settled: no answer from the job service after the request left (UND_ERR_CONNECT_TIMEOUT); the job may be running there. It may be billed; do not re-run\\n'); process.exit(5); }
if (e.FAKE_MODE === 'laneOnly') { process.stderr.write('[runner] lane=remote account=service model=default cost=not reported\\n'); process.exit(7); }
if (e.FAKE_MODE === 'rejected') { process.stderr.write('[runner] lane=remote account=service model=default cost=not reported\\n[runner] job failed: the job service rejected the job: repo must be one of alpha, beta, gamma\\n'); process.exit(1); }
process.stderr.write('[runner] job abc12345 is queued on the job service\\n[runner] job abc12345 is running on the job service\\n');
if (rest.includes('--steps')) process.stderr.write('[runner] step Reading src/app.mjs\\n[runner] step ' + (e.FAKE_STEP_TEXT ?? 'Running the tests') + '\\n');
if (e.FAKE_NO_NEWLINE) process.stderr.write('[runner] step Last words');
if (e.FAKE_MODE === 'fail') { process.stderr.write('the model call failed\\n'); process.exit(1); }
if (e.FAKE_MODE === 'hang') setInterval(() => {}, 1000);
else if (e.FAKE_MODE === 'browser') process.stdout.write('RESULT: {"status":"blocked","needs":["signed-in-browser"],"result":"The app opens a Google sign-in page. Can you sign the browser in?","class":"accounts","suggestion":"Sign in once","evidence":"The page showed a sign-in page and neither OF_BROWSER_CDP nor OF_BROWSER_ERROR is set"}\\n');
else if (e.FAKE_MODE === 'other') process.stdout.write('RESULT: {"status":"blocked","result":"Which colour should the badge be?","class":"brand","suggestion":"Blue","evidence":"The ticket does not say"}\\n');
else if (e.FAKE_MODE === 'say') process.stdout.write('RESULT: ' + e.FAKE_SAY + '\\n');
else if (e.FAKE_MODE === 'mac') process.stdout.write('RESULT: {"status":"blocked","needs":"desktop-app","result":"it needs a Mac to build the Mac app"}\\n');
else if (e.FAKE_MODE === 'needs') process.stdout.write('No 1Password sign-in here.\\nRESULT: {"status":"blocked","needs":["engine"],"result":"it needs the 1Password sign-in"}\\n');
else {
  const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  const work = mkdtempSync(join(e.FAKE_TMP, 'far-'));
  g(work, 'clone', '-q', '--branch', arg('--branch'), e.FAKE_ORIGIN, 'c');
  writeFileSync(join(work, 'c', 'made-there.txt'), 'built on the other machine ' + Date.now() + '\\n');
  g(join(work, 'c'), 'add', '.'); g(join(work, 'c'), 'commit', '-q', '-m', 'work from the other machine');
  const made = g(join(work, 'c'), 'rev-parse', 'HEAD').trim();
  // unpushed: the push there is refused, and the agent names its commit; unnamed: the same, and it names none; none: no commit at all.
  // moved, clash and refused: another push moves the branch while the job works, with a commit to another file (moved, refused) or to
  // the same file (clash). moved and clash push with the command the brief gives, as an agent there does; refused pushes with a bare
  // git push, so the remote refuses it, and the job ends with exit 1.
  const gitEnv = { ...e, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 'noreply@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 'noreply@example.invalid' };
  // limit: the job service stops the job at its limit (exit 1, "timed out"), with an edit no commit holds, and pushes the commit
  // the job made itself before it removes the checkout, as the live one does.
  // saved: the same, after the saver the brief gives has run (its wait cut to nothing): one commit of the edit, pushed; an edit
  // made after it is lost. The checkout there has no git config identity, its environment names another identity, and it does not
  // hide the run's notes from git.
  // late: the saver has run, and the job then finishes: it commits one more file on top and pushes with the command the brief
  // gives. lateTop: the same with nothing more to commit, and it names the saver's commit.
  if (['saved', 'late', 'lateTop'].includes(e.FAKE_MODE)) {
    writeFileSync(join(work, 'c', 'half-done.txt'), 'no commit holds this\\n');
    for (const d of ['.proof', '.report']) { mkdirSync(join(work, 'c', d)); writeFileSync(join(work, 'c', d, 'note.md'), 'a note of the run\\n'); }
    execFileSync('sh', ['-c', /nohup sh -c '([^']*)'/.exec(prompt)[1].replace('sleep $s', 'sleep 0')], { cwd: join(work, 'c'), env: { ...gitEnv, HOME: mkdtempSync(join(e.FAKE_TMP, 'home-')), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    writeFileSync(join(work, 'c', 'too-late.txt'), 'made after the saver\\n');
    if (e.FAKE_MODE !== 'saved') {
      const c = join(work, 'c');
      if (e.FAKE_MODE === 'late') { g(c, 'add', 'too-late.txt'); g(c, 'commit', '-q', '-m', 'finished after the saver'); }
      execFileSync('bash', ['-c', /Commit your work and push it with \`([^\`]+)\`/.exec(prompt)[1]], { cwd: c, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      process.stdout.write('RESULT: {"status":"done","result":"added made-there.txt","leftOut":[],"commit":"' + g(c, 'rev-parse', 'HEAD').trim() + '"}\\n');
      process.exit(0);
    }
    process.stderr.write('[runner] lane=remote account=service model=default cost=not reported\\n[runner] job failed: timed out\\n'); process.exit(1);
  }
  if (e.FAKE_MODE === 'noanswer') {
  // The first request gets no answer; the same request again is answered from the store, as the job runner does; a new one works.
  const f = join(e.FAKE_TMP, 'seen.json'), seen = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : [];
  writeFileSync(f, JSON.stringify([...seen, prompt]));
  if (seen.includes(prompt)) { process.stderr.write('[poolshark] settled: an identical request settled at 2026-12-22T19:42:26.331Z. It may be billed; do not re-run\\n'); process.exit(5); }
  if (!seen.length) { process.stderr.write('[poolshark] settled: no answer from the job service after the request left\\n'); process.exit(5); }
}
if (e.FAKE_MODE === 'settled') { process.stderr.write('[poolshark] lane=none account=null model=default cost=not reported\\n[poolshark] settled: an identical request settled at 2026-12-22T19:42:26.331Z. It may be billed; do not re-run\\n'); process.exit(5); }
  if (e.FAKE_MODE === 'limit') { writeFileSync(join(work, 'c', 'half-done.txt'), 'no commit holds this\\n'); g(join(work, 'c'), 'push', '-q', 'origin', 'HEAD:' + arg('--branch')); process.stderr.write('[runner] lane=remote account=service model=default cost=not reported\\n[runner] job failed: timed out\\n'); process.exit(1); }
  if (['moved', 'clash', 'refused'].includes(e.FAKE_MODE)) {
    const m = join(mkdtempSync(join(e.FAKE_TMP, 'mover-')), 'm');
    g(e.FAKE_TMP, 'clone', '-q', '--branch', arg('--branch'), e.FAKE_ORIGIN, m);
    writeFileSync(join(m, e.FAKE_MODE === 'clash' ? 'made-there.txt' : 'moved.txt'), 'pushed while the job ran\\n');
    g(m, 'add', '.'); g(m, 'commit', '-q', '-m', 'a push while the job ran'); g(m, 'push', '-q', 'origin', 'HEAD:' + arg('--branch'));
    const c = join(work, 'c');
    if (e.FAKE_MODE === 'refused') {
      try { g(c, 'push', 'origin', 'HEAD:' + arg('--branch')); } catch (x) { process.stderr.write(String(x.stderr)); process.stdout.write('RESULT: {"status":"done","result":"added made-there.txt","leftOut":[],"commit":"' + made + '"}\\n'); process.exit(1); }
    }
    const push = /Commit your work and push it with \`([^\`]+)\`/.exec(prompt)[1];
    try { execFileSync('bash', ['-c', push], { cwd: c, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (x) {
      if (!existsSync(join(c, '.git', 'MERGE_HEAD'))) { process.stderr.write(String(x.stderr)); process.exit(1); }
      const theirs = g(c, 'rev-parse', 'origin/' + arg('--branch')).trim();
      g(c, 'merge', '--abort');
      process.stdout.write('RESULT: ' + JSON.stringify({ status: 'failed', result: 'my commits conflict with the branch', conflict: 'made-there.txt, branch ' + arg('--branch') + ', mine ' + made + ', the branch ' + theirs }) + '\\n');
      process.exit(0);
    }
    process.stdout.write('RESULT: {"status":"done","result":"added made-there.txt","leftOut":[],"commit":"' + g(c, 'rev-parse', 'HEAD').trim() + '"}\\n');
  } else if (e.FAKE_MODE === 'prepush' || e.FAKE_MODE === 'prepush13') {
    // The repository's push check refuses the push (the branch did not move). The next try, told the faults, pushes.
    if (prompt.includes('Fix these faults first')) { writeFileSync(join(work, 'c', 'fixed.txt'), prompt); g(join(work, 'c'), 'add', '.'); g(join(work, 'c'), 'commit', '-q', '-m', 'fix the faults'); g(join(work, 'c'), 'push', '-q', 'origin', 'HEAD:' + arg('--branch')); process.stdout.write('RESULT: {"status":"done","result":"fixed","commit":"' + g(join(work, 'c'), 'rev-parse', 'HEAD').trim() + '"}\\n'); process.exit(0); }
    const n = e.FAKE_MODE === 'prepush' ? 3 : 13;
    process.stderr.write('prepush: ' + n + ' fault(s)\\n  - tests/a.test.mjs: no test reaches src/a.mjs\\nerror: failed to push some refs to \\'origin\\'\\n'); process.exit(1);
  } else if (e.FAKE_MODE === 'rewrote') {
    // The job rewrites the branch (as a rebase on main does) while nobody else pushes: its plain push is no fast-forward, so the
    // remote refuses it, and the job ends with exit 1.
    const c = join(work, 'c');
    g(c, 'checkout', '-q', '--orphan', 'rewritten'); g(c, 'commit', '-q', '-m', 'the same work on a new base');
    try { g(c, 'push', 'origin', 'HEAD:' + arg('--branch')); } catch (x) { process.stderr.write(String(x.stderr)); process.stdout.write('RESULT: {"status":"done","result":"rebased","leftOut":[],"commit":"' + g(c, 'rev-parse', 'HEAD').trim() + '"}\\n'); process.exit(1); }
  } else if (e.FAKE_MODE === 'unpushed') process.stdout.write('NOT PUSHED: the push hook refused the branch.\\nRESULT: {"status":"done","result":"added made-there.txt","leftOut":[],"commit":"' + made + '"}\\n');
  else if (e.FAKE_MODE === 'unnamed') process.stdout.write('NOT PUSHED.\\nRESULT: {"status":"done","result":"added made-there.txt","leftOut":[]}\\n');
  // review: a step that reads only: no commit, no push, and no commit field. forgot: the same from a build, which names "commit": null
  // once the engine sends the step there again for it.
  // headtyped: nothing pushed, the branch did not move, and the commit named has the start of the branch head and a made-up rest.
  else if (e.FAKE_MODE === 'headtyped') process.stdout.write('RESULT: {"status":"done","result":"took the pictures","commit":"' + g(join(work, 'c'), 'rev-parse', 'HEAD~1').trim().slice(0, 7) + '0'.repeat(33) + '"}\\n');
  else if (e.FAKE_MODE === 'review' || (e.FAKE_MODE === 'forgot' && !again)) process.stdout.write('RESULT: {"status":"done","result":"every line is met"}\\n');
  else if (e.FAKE_MODE === 'forgot') process.stdout.write('RESULT: {"status":"done","result":"nothing to add","leftOut":[],"commit":null}\\n');
  else if (e.FAKE_MODE === 'none') process.stdout.write('Main already holds it.\\nRESULT: {"status":"done","result":"nothing to add","leftOut":[],"commit":null}\\n');
  else if (e.FAKE_MODE !== 'shots') {
    g(join(work, 'c'), 'push', '-q', 'origin', 'HEAD:' + arg('--branch'));
    // mistyped: the push worked, and the commit named has the right start and a made-up rest.
    const typed = e.FAKE_MODE === 'mistyped' ? made.slice(0, 7) + (made[7] === 'a' ? 'b' : 'a').repeat(33) : made;
    process.stdout.write('I added the file.\\nRESULT: {"status":"done","result":"added made-there.txt","leftOut":[],"commit":"' + typed + '"}\\n');
  } else {
    g(join(work, 'c'), 'push', '-q', 'origin', 'HEAD:' + arg('--branch'));
    // A build of a screen: two pictures in the checkout, not committed with the work, pushed with the command the note gives.
    mkdirSync(join(work, 'c', 'shots'));
    writeFileSync(join(work, 'c', 'shots', 'home.png'), Buffer.from(e.FAKE_PNG, 'hex'));
    writeFileSync(join(work, 'c', 'shots', 'menu.png'), Buffer.from(e.FAKE_PNG + '00', 'hex'));
    const told = /with this command \\(<the paths> is the list of their paths\\): \`([^\`]+)\`/.exec(prompt)[1];
    mkdirSync(join(work, 'c', '.report')); writeFileSync(join(work, 'c', '.report', 'plan.md'), '# The plan\\n\\nTwo steps.\\n');
    writeFileSync(join(work, 'c', '.gitignore'), 'shots/\\n.report/\\n'); // a folder git ignores, as .proof is in a run's worktree
    g(join(work, 'c'), 'add', '.gitignore'); g(join(work, 'c'), 'commit', '-q', '-m', 'ignore the shots'); g(join(work, 'c'), 'push', '-q', 'origin', 'HEAD:' + arg('--branch'));
    const last = g(join(work, 'c'), 'rev-parse', 'HEAD').trim();
    execFileSync('bash', ['-c', told.replace('<the paths>', 'shots/home.png shots/menu.png .report/plan.md')], { cwd: join(work, 'c'), env: { ...e, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 'noreply@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 'noreply@example.invalid' } });
    process.stdout.write('RESULT: ' + JSON.stringify({ status: 'done', result: 'built the home screen', commit: e.FAKE_NAME_SHOTS ? g(join(work, 'c'), 'rev-parse', 'HEAD').trim() : last, images: [{ label: 'Home', image: 'shots/home.png', shows: 'screen' }], findings: [{ key: 'f1', title: 'The menu overlaps the footer', problem: 'p', detail: 'd', image: './shots/menu.png' }] }) + '\\n');
  }
}
`);
  return [process.execPath, file];
}
export function world() {
  const root = tmp(), origin = join(root, 'origin.git'), repo = join(root, 'repo'), log = join(root, 'log');
  writeFileSync(log, '');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  const cmd = fakeRunner(root);
  const env = mode => ({ ...process.env, FAKE_MODE: mode, FAKE_LOG: log, FAKE_ORIGIN: origin, FAKE_TMP: root, FAKE_PNG: PNG.toString('hex') });
  const said = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  return { root, origin, repo, cmd, env, said };
}
export function agentRig(w, mode, answer = 'RESULT: {"status":"done","result":"ran here"}\n', body = 'Add made-there.txt', remote = {}, extra = {}) {
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'Add a file', body });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
  db.kv(`${PLACE}T-1#1`, 'remote');
  const here = [], prompts = [], cut = { fetches: 0, downFrom: Infinity };
  const local = async (cmd, args, o) => {
    if (cmd !== 'git') { here.push(cmd); prompts.push(o?.input); return answer; }
    // A transfer that breaks: the ticket branch cannot be fetched from fetch number `cut.downFrom` on.
    if (args.includes('fetch') && args.some(a => /^\+refs\/heads\/(?!main:).*:refs\/remotes\//.test(String(a)))) { cut.fetches++; if (cut.fetches >= cut.downFrom) throw cut.error ?? new Error('the network is down'); }
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
  };
  const saved = { ...process.env };
  Object.assign(process.env, w.env(mode));
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', run: local, git: local, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'], ...remote }, ...extra });
  const done = () => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); };
  const go = (run = 'T-1#1') => agent.run({ db, run, step: { id: 's1' }, ticket: db.ticket('T-1'), outputs: {} });
  const again = run => { db.moveRun('T-1#1', ['running'], 'cancelled'); assert.ok(db.startRun({ id: run, ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' })); db.kv(`${PLACE}${run}`, 'remote'); };
  return { db, agent, go, again, done, here, prompts, cut, now: () => t, wait: ms => { t += ms; } };
}
// Live, 2026-12-22: the review of an outcome with a repository of its own ran on a burst cell, ended done, and was thrown away
// for "no new commit, and the agent there named no commit"; the owner was asked "Try again, or drop it?".
export const REVIEW = { id: 'review', steps: [{ id: 'review', kind: 'agent', index: 'index/review.md' }, { id: 'apply', kind: 'code', run: 'outcome.apply' }] };
export const BUILD = { id: 'build', steps: [{ id: 's1', kind: 'agent', index: 'index/build.md' }, { id: 'push', kind: 'code', run: 'github.push' }] };
// The job receiver of this machine (remoteSlots.receiver): the run has a local slot and no place mark; the other machine's command would fail.
export const receiverRig = (w, mode, answer, set = {}) => {
  const rig = agentRig(w, mode, answer, undefined, { cmd: ['false'], receiver: { cmd: w.cmd }, ...set });
  rig.db.kvDelete(`${PLACE}T-1#1`);
  return rig;
};
// Each try places the run there again, as the next tick would once the hold ends.
export const holdThere = async rig => { rig.db.kv(`${PLACE}T-1#1`, 'remote'); return rig.go().catch(x => x); };
export const downAlarms = db => db.alarms().filter(a => a.key === 'engine:remote-down');
// OSS-4727: the tries. Each send of one agent step to one machine is one row, with the machine, the sheet, the needs and how it ended.
export const sheetsFor = (db, machines) => { for (const m of machines) db.sheetPut({ machine: m, hash: `h-${m.replace(/\W/g, '')}`, body: JSON.stringify({ os: 'linux', repos: ['r', 'none'], minutes: 90, browser: false, board: false, rewrite: false, vault: false, build: 'r1' }), sent: true }); };
// FAKE_SAY is set after the rig took its copy of the environment, so the rig's own done() takes it out again.
export const say = (w, answer) => { const rig = agentRig(w, 'say'); process.env.FAKE_SAY = JSON.stringify(answer); return rig; };
