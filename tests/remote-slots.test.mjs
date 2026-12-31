// Remote slots (adapters.agent.remoteSlots): a run placed on another machine sends its agent steps through one plugged-in command,
// and its work comes back over the ticket branch. A job that was not taken, a stop and a dead job process lose no work.
import { isPrPace, WRITE_PACE_WORDS } from '../src/error-kind.mjs';
import { test, before, after } from 'node:test';
import { diagnose } from '../src/diagnose.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { placeRun, cellView, longestAgentMs, seats, railwayFits } from '../src/place.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { NO_LIMIT_MIN, remoteCall, remoteOf, remoteNote, homeNote, commitNote, needsNote, jobMinutes, SAVE_EDITS, UNFINISHED_MARK, dropUnfinished, PLACE, DOWN, DIRECT, RECEIVER, RECEIVER_DOWN, FAILS, FAILS_IN_ROW, DOWN_WHY, jobRepos } from '../adapters/agent/remote.mjs';
import { farFailed, OUT, failedAt } from '../adapters/agent/cells.mjs';
// The places the run failed on, or null: a run that fails on its place goes to the next one by the rule.
const moved = (db, run) => (failedAt(db, run).length ? failedAt(db, run).map(f => `${f.at}: ${f.why}`).join('; ') : null);
import { CELL, JOB } from '../src/burst.mjs';
import { freeCell } from '../src/place.mjs';
import { otherBranchPush } from '../cell/client.mjs';
import { seenFaults } from '../src/seen-build.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { pictured } from '../src/pictures.mjs';
import { runJob } from '../src/runner.mjs';
import { remember, forget, MASK } from '../src/secrets.mjs';
import { noHooks } from './fixtures/no-hooks.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'of-remote-test-'));
// The fixture's repositories are throwaway ones in a temp folder. A push hook the machine sets for real work (it refuses every
// branch but the one a job owns) must not judge them: git there reads no hooks folder but an empty one, and nothing else changes.
noHooks({ before, after });
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'); // a picture's first bytes: enough to keep
const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
// The job client's own brief check (cell/client.mjs), the real one: a job may push only its own branch, so a `git push` command in the
// brief to any other branch refuses the whole job before it starts (exit 2). The fake runner below asks it too.
const CLIENT = new URL('../cell/client.mjs', import.meta.url).href;
const until = async (ok, ms = 8000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise(r => setTimeout(r, 25)); return ok(); };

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
if (e.FAKE_HAS) log('has ' + (/This machine has: ([^.]*)\\./.exec(prompt) ?? [])[1]);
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
if (e.OF_BROWSER_JOB) { const b = JSON.parse(e.OF_BROWSER_JOB); log('browser ' + b.run); log('browser-apps ' + JSON.stringify(b.apps ?? null)); process.stderr.write('[runner] browser-lines ' + JSON.stringify([{ at: 5, run: b.run, ticket: b.ticket, app: 'shop', opened: true, asked: false, tabsLeft: 0, filesLeft: 0, end: 'end', machine: b.machine, keys: true }]) + '\\n'); }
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
  if (['moved', 'clash', 'refused', 'behind'].includes(e.FAKE_MODE)) {
    const m = join(mkdtempSync(join(e.FAKE_TMP, 'mover-')), 'm');
    g(e.FAKE_TMP, 'clone', '-q', '--branch', arg('--branch'), e.FAKE_ORIGIN, m);
    writeFileSync(join(m, e.FAKE_MODE === 'clash' ? 'made-there.txt' : 'moved.txt'), 'pushed while the job ran\\n');
    g(m, 'add', '.'); g(m, 'commit', '-q', '-m', 'a push while the job ran'); g(m, 'push', '-q', 'origin', 'HEAD:' + arg('--branch'));
    const c = join(work, 'c');
    if (e.FAKE_MODE === 'refused' || e.FAKE_MODE === 'behind') {
      try { g(c, 'push', 'origin', 'HEAD:' + arg('--branch')); } catch (x) { process.stderr.write(String(x.stderr) + (e.FAKE_MODE === 'behind' ? 'hint: Updates were rejected because a pushed branch tip is behind its remote\\nhint: counterpart.\\n' : '')); process.stdout.write('RESULT: {"status":"done","result":"added made-there.txt","leftOut":[],"commit":"' + made + '"}\\n'); process.exit(1); }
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

import { readBrowser } from '../src/browser-field.mjs';
function world() {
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

test('remote slots are off without a command or a count, 0 slots are not off, and the settings get their defaults', () => {
  assert.equal(remoteOf(undefined), null);
  assert.equal(remoteOf({ cmd: ['x'] }), null);
  assert.equal(remoteOf({ cmd: ['x'], slots: 1, timeoutMin: null }).noLimit, true, 'timeoutMin null says no time limit');
  assert.equal(remoteOf({ cmd: ['x'], slots: 1 }).noLimit, undefined);
  assert.equal(remoteOf({ cmd: ['x'], slots: 0 }).slots, 0, '0 slots keep the placement rules on');
  assert.equal(remoteOf({ cmd: [], slots: 2 }), null);
  assert.deepEqual(remoteOf({ cmd: ['x', 'y'], slots: 2 }), { cmd: ['x', 'y'], slots: 2, repos: [], timeoutMin: 120, downSec: 300, steps: true, guard: { loadPerCore: 1.5, freeRatio: 0.1 }, has: { here: ['signed-in-browser', 'board-data', 'engine', 'mac', 'desktop-app', 'long-run'], other: ['mac'], cells: [] }, repoNeeds: {} });
  assert.equal(remoteOf({ cmd: ['/opt/bin/runner'], slots: 1 }).steps, true, 'a job runner gets live steps with no setting');
  assert.equal(remoteOf({ cmd: ['/opt/bin/runner'], slots: 1, steps: false }).steps, undefined, 'steps: false turns them off');
  assert.equal(remoteOf({ cmd: ['/opt/bin/poolshark', 'x'], slots: 1 }).steps, undefined, 'poolshark does not take --steps: off by default');
  assert.equal(remoteOf({ cmd: ['node', 'x'], slots: 1 }).steps, true);
  assert.equal(remoteOf({ cmd: ['poolshark.mjs'], slots: 1, steps: true }).steps, true, 'steps: true turns them on for it too');
});

test('placement: a new run takes a remote cell first whatever its repository, waits while they are full, and the local cell is for a run that failed there', () => {
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  const remote = remoteOf({ cmd: ['x'], slots: 2, repos: ['priv'] }), total = 3; // 2 remote cells, 1 local cell
  const add = (id, repo) => { db.upsertTicket({ id, source: 'test', job: 'build', repo }); return db.ticket(id); };
  const start = (id, where) => { assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', owner: 'me' })); if (where === 'remote') db.kv(`${PLACE}${id}#1`, 'remote'); };
  assert.equal(placeRun(db, add('P1', 'priv'), { remote: null, total }), 'local', 'off: every run is local and nothing limits it');
  assert.equal(placeRun(db, add('O1', 'open'), { remote, total }), 'remote', 'a repository that is not listed goes there too');
  for (const id of ['P1', 'P2']) { assert.equal(placeRun(db, add(id, 'priv'), { remote, total }), 'remote'); start(id, 'remote'); }
  assert.equal(placeRun(db, add('P3', 'priv'), { remote, total }), null, 'the remote cells are full: a new run waits, it does not take the local cell');
  start('O1', 'local');
  db.kvJson('failedat:O1#1', [{ at: 'other', why: 'its job was refused' }]);
  const view = cellView(db, { remote, total });
  assert.deepEqual([view.local.map(c => c?.ticket ?? null), view.remote.map(c => c?.ticket ?? null)], [['O1'], ['P1', 'P2']]);
  // A run that ended frees its cell, and its place is dropped.
  db.moveRun('P1#1', ['running'], 'done');
  assert.equal(placeRun(db, db.ticket('P3'), { remote, total }), 'remote');
  assert.equal(db.kv(`${PLACE}P1#1`), null);
  // After a job that was not taken, no run is placed there until the hold ends.
  db.kv(DOWN, t + 60_000);
  assert.equal(placeRun(db, db.ticket('P3'), { remote, total }), null);
  assert.equal(cellView(db, { remote, total }).remoteDownUntil, t + 60_000);
  t += 61_000;
  assert.equal(placeRun(db, db.ticket('P3'), { remote, total }), 'remote');
});

test('placement: the longest agent step places nothing: a run with a step longer than the other machine allows goes there first', () => {
  const db = open(':memory:', { now: () => 1e12 });
  const remote = remoteOf({ cmd: ['x'], slots: 2, repos: ['priv'], timeoutMin: 120 }), total = 3;
  db.upsertTicket({ id: 'L1', source: 'test', job: 'build', repo: 'priv' });
  const limitMs = s => (s.timeout ?? 600) * 1000;
  const book = mins => ({ steps: [{ id: 'a', kind: 'agent', timeout: 30 * 60 }, { id: 'c', kind: 'code', timeout: 900 * 60 }, { id: 'b', kind: 'agent', timeout: mins * 60 }] });
  assert.equal(longestAgentMs(book(180), limitMs), 180 * 60_000, 'a code step does not count');
  assert.equal(longestAgentMs({ steps: [{ id: 'w', kind: 'workflow', workflow: 'child' }], children: { child: book(150) } }, limitMs), 150 * 60_000, 'a reached runbook counts');
  assert.equal(placeRun(db, db.ticket('L1'), { remote, total, longestMs: longestAgentMs(book(180), limitMs) }), 'remote', 'a 180-minute step: the step send finds it out');
  assert.equal(placeRun(db, db.ticket('L1'), { remote, total, longestMs: longestAgentMs(book(60), limitMs) }), 'remote');
});

test('the command gets the job without the job tag, the answer comes back, and each kind of end is told apart', async () => {
  const w = world();
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  const base = { cmd: w.cmd, cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'do it on another machine', timeoutMs: 600_000, permissionMode: 'bypassPermissions', caller: 'of:T-1' };
  const notes = [];
  const text = await remoteCall({ ...base, env: { ...w.env('ok'), OF_JOB_TAG: 'tag-1' }, onNote: n => notes.push(n) });
  assert.match(text, /RESULT: \{"status":"done"/);
  assert.deepEqual(JSON.parse(w.said()[0].slice(4)), { repo: 'r', branch: 'of/b-cd4a8a25abc2', timeout: '10', mode: 'bypassPermissions', model: null, caller: 'of:T-1', cwd: realpathSync(w.repo), tag: null, told: true, steps: false });
  assert.deepEqual(notes, ['Queued on the other machine (job abc12345)', 'Running on the other machine (job abc12345)']);
  await assert.rejects(remoteCall({ ...base, env: w.env('busy') }), e => e.remoteDown === true && /no account has room/.test(e.message));
  // A runner with no remote service part names the job service in its last lane: that lane's words come first on the card (a copy
  // engine with the job runner pointed at a closed address, 2026-12-22: the card showed only the credit lane).
  await assert.rejects(remoteCall({ ...base, env: w.env('no-service') }), e => e.remoteDown === true && /^the other machine took no job, so it runs here: pool: a --repo job runs only through the job service, which this machine does not reach; \[runner\] lane=none reason=credit/.test(e.message));
  await assert.rejects(remoteCall({ ...base, env: w.env('usage') }), e => e.remoteDown === true && /push it first \| usage: runner/.test(e.message), 'a call the command does not accept starts no job: the step may run here');
  await assert.rejects(remoteCall({ ...base, env: w.env('fail') }), e => !e.remoteDown && e.code === 1 && e.kind === 'transient' && /the model call failed/.test(e.message));
  await assert.rejects(remoteCall({ ...base, steps: true, env: w.env('fail') }), e => /the model call failed/.test(e.message) && !/Reading src\/app\.mjs/.test(e.message), 'a step line is no part of the reason');
  await assert.rejects(remoteCall({ ...base, cmd: [join(w.root, 'no-such-command')], env: w.env('ok') }), e => e.remoteDown === true);
  assert.equal((await remoteCall({ ...base, timeoutMs: 9 * 3_600_000, timeoutMin: 120, model: 'm1', env: w.env('ok') }), JSON.parse(w.said().at(-1).slice(4)).timeout), '120', 'the step limit is cut to the most the other machine allows');
});

test('step lines reach the card: by default each one is the run\'s live act, in order', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  const acts = [], note = rig.db.noteAct;
  rig.db.noteAct = (id, text) => { acts.push(text); note(id, text); };
  try {
    assert.equal((await rig.go()).status, 'done');
    assert.equal(JSON.parse(w.said()[0].slice(4)).steps, true, 'the command gets --steps');
    assert.deepEqual(acts.filter(a => !/on the other machine/.test(a)), ['Reading src/app.mjs', 'Running the tests']);
    assert.equal(rig.db.run('T-1#1').act, 'Running the tests');
  } finally { rig.done(); }
});

test('with steps: false the command gets no --steps, and no step line is read', async () => {
  const w = world(), rig = agentRig(w, 'ok', undefined, undefined, { steps: false });
  const acts = [], note = rig.db.noteAct;
  rig.db.noteAct = (id, text) => { acts.push(text); note(id, text); };
  try {
    assert.equal((await rig.go()).status, 'done');
    assert.equal(JSON.parse(w.said()[0].slice(4)).steps, false);
    assert.equal(acts.filter(a => !/on the other machine/.test(a)).length, 0);
  } finally { rig.done(); }
});

test('a runner that refuses --steps as an unknown argument gets the same job without it at once, and no more --steps after', async () => {
  const w = world();
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  const notes = [], call = { cmd: w.cmd, cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'p', timeoutMs: 600_000, steps: true, caller: 'of:T-1', env: { ...w.env('ok'), FAKE_UNKNOWN: '--steps' }, onNote: n => notes.push(n) };
  assert.match(await remoteCall(call), /RESULT: \{"status":"done"/);
  assert.equal(w.said()[0], 'unknown --steps');
  assert.equal(JSON.parse(w.said()[1].slice(4)).steps, false, 'the same job again, without --steps');
  assert.equal(JSON.parse(w.said()[1].slice(4)).caller, 'of:T-1', 'the other flags stay');
  assert.deepEqual(notes, ['Queued on the other machine (job abc12345)', 'Running on the other machine (job abc12345)']);
  await remoteCall(call);
  assert.equal(w.said().length, 3, 'the next job goes without --steps at once');
  assert.equal(JSON.parse(w.said()[2].slice(4)).steps, false);
});

test('a refusal of --steps lasts ten minutes: the next job after that asks for the live steps again', async () => {
  const w = world();
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  const t0 = Date.now() + 86_400_000, notes = [];
  const call = { cmd: [...w.cmd, 'expiry'], cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'p', timeoutMs: 600_000, steps: true, onNote: n => notes.push(n) };
  await remoteCall({ ...call, now: () => t0, env: { ...w.env('ok'), FAKE_UNKNOWN: '--steps' } });
  await remoteCall({ ...call, now: () => t0 + 60_000, env: w.env('ok') });
  assert.equal(JSON.parse(w.said().filter(l => l.startsWith('run ')).at(-1).slice(4)).steps, false, 'still dropped a minute later');
  await remoteCall({ ...call, now: () => t0 + 11 * 60_000, env: w.env('ok') });
  assert.equal(JSON.parse(w.said().filter(l => l.startsWith('run ')).at(-1).slice(4)).steps, true, 'asked again after ten minutes');
  assert.ok(notes.includes('Running the tests'), 'its step lines reach the card');
});

test('a last step line with no newline, written as the job ends, still reaches the card', async () => {
  const w = world();
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  const notes = [];
  await remoteCall({ cmd: [...w.cmd, 'nonl'], cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'p', timeoutMs: 600_000, steps: true, env: { ...w.env('ok'), FAKE_NO_NEWLINE: '1' }, onNote: n => notes.push(n) });
  assert.equal(notes.at(-1), 'Last words');
});

test('a runner that refuses --caller gets the job without it; any other unknown argument is still a refusal', async () => {
  const w = world();
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  const call = { cmd: w.cmd, cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'p', timeoutMs: 600_000, caller: 'of:T-1', env: { ...w.env('ok'), FAKE_UNKNOWN: '--caller' } };
  await remoteCall(call);
  assert.deepEqual([w.said()[0], JSON.parse(w.said()[1].slice(4)).caller], ['unknown --caller', null]);
  await assert.rejects(remoteCall({ ...call, model: 'm1', env: { ...w.env('ok'), FAKE_UNKNOWN: '--model' } }), e => e.remoteDown === true && /unknown argument --model/.test(e.refused), 'a flag the step asked for is not dropped');
});

test('a refused --steps holds no ticket, uses no try and does not pause the other machine', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  process.env.FAKE_UNKNOWN = '--steps';
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done');
    assert.deepEqual(rig.here, [], 'the step ran on the other machine');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1);
    assert.equal(rig.db.kv(DOWN), null, 'the other machine is not paused');
    assert.equal(rig.db.kv('remote:fails'), null, 'no failure is counted');
  } finally { rig.done(); }
});

test('a step line that holds a 1Password value of the step reaches the card masked', async () => {
  const w = world(), secret = 'fake-vault-value-7731';
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  remember(secret);
  try {
    const notes = [];
    await remoteCall({ cmd: w.cmd, cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'p', timeoutMs: 600_000, steps: true, env: { ...w.env('ok'), FAKE_STEP_TEXT: `Running curl -H "key: ${secret}"` }, onNote: n => notes.push(n) });
    assert.equal(notes.at(-1), `Running curl -H "key: ${MASK}"`);
    assert.ok(!notes.some(n => n.includes(secret)));
  } finally { forget(); }
});

test('a stop here cancels the job there', async () => {
  const w = world();
  const stop = new AbortController();
  const going = remoteCall({ cmd: w.cmd, repo: 'r', branch: 'b', prompt: 'p', timeoutMs: 600_000, signal: stop.signal, env: { ...w.env('hang'), FAKE_CANCEL_MS: '800' } });
  assert.ok(await until(() => w.said().length === 1));
  await new Promise(r => setTimeout(r, 300)); // the job line is read
  stop.abort();
  let stopping;
  await assert.rejects(going, e => { stopping = e.stopping; return e.aborted === true; });
  assert.ok(stopping, 'the stop carries the wait for its cancel command');
  await stopping; // the cancel command has ended before the test ends: no child or pipe is left open
  assert.ok(w.said().includes('cancel abc12345'), w.said().join('\n'));
});

test('a job process that dies leaves a guard that ends the command and cancels the job there', async () => {
  const w = world();
  const script = join(w.root, 'job.mjs');
  writeFileSync(script, `import { remoteCall } from ${JSON.stringify(new URL('../adapters/agent/remote.mjs', import.meta.url).href)};
remoteCall({ cmd: ${JSON.stringify(w.cmd)}, repo: 'r', branch: 'b', prompt: 'p', timeoutMs: 600000 }).catch(() => {});
setTimeout(() => process.kill(process.pid, 'SIGKILL'), 1500);`);
  try { execFileSync(process.execPath, [script], { env: w.env('hang'), stdio: 'ignore' }); } catch { /* it kills itself */ }
  assert.ok(await until(() => w.said().includes('cancel abc12345'), 10_000), w.said().join('\n'));
});

function agentRig(w, mode, answer = 'RESULT: {"status":"done","result":"ran here"}\n', body = 'Add made-there.txt', remote = {}, extra = {}) {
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
  const settings = { repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', run: local, git: local, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'], ...remote }, ...extra };
  // With a state file in the settings, the agent is the one the engine's own settings builder makes (src/engine.mjs): a hand-made agent hid that it never got the state folder.
  const built = extra.db ? import('../src/engine.mjs').then(m => m.buildEngine({ db: extra.db, adapters: { agent: settings }, runbooks: {}, workflows: {}, base: process.cwd() }, { db })).then(b => b.adapters.agent) : null;
  const agent = built ? { run: async (...a) => (await built).run(...a), dir: (...a) => cliAgent(settings).dir(...a) } : cliAgent(settings);
  const done = () => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); };
  const go = (run = 'T-1#1') => agent.run({ db, run, step: { id: 's1' }, ticket: db.ticket('T-1'), outputs: {} });
  const again = run => { db.moveRun('T-1#1', ['running'], 'cancelled'); assert.ok(db.startRun({ id: run, ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' })); db.kv(`${PLACE}${run}`, 'remote'); };
  return { db, agent, go, again, done, here, prompts, cut, now: () => t, wait: ms => { t += ms; } };
}

test('a run placed there: the ticket branch goes out first, the step runs through the command, and its commits come into the worktree', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done');
    assert.equal(out.result, 'added made-there.txt');
    assert.deepEqual(rig.here, [], 'no agent ran on this machine');
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.ok(existsSync(join(dir, 'made-there.txt')), 'the commit made there is in the run worktree');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', `refs/heads/${out.branch}`).trim());
    assert.equal(sh(dir, 'rev-parse', '--abbrev-ref', '@{upstream}').trim(), `origin/${out.branch}`, 'the run branch follows its copy on the remote');
    assert.equal(JSON.parse(w.said()[0].slice(4)).branch, out.branch);
    assert.equal(JSON.parse(w.said()[0].slice(4)).repo, 'origin', 'the repository is named by the last part of its remote address');
    assert.equal(realpathSync(JSON.parse(w.said()[0].slice(4)).cwd), realpathSync(dir), 'the command starts in the run worktree');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote', 'the run keeps its place for its next step');
  } finally { rig.done(); }
});

test('a step longer than the other machine allows fails there and runs at the next place, in the run worktree; a shorter one goes there with its own limit', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  try {
    const long = () => rig.agent.run({ db: rig.db, run: 'T-1#1', step: { id: 's1', timeout: 180 * 60 }, ticket: rig.db.ticket('T-1'), outputs: {} });
    await assert.rejects(long(), e => e.lacks === true && /its limit is over 120 minutes\), so the run goes to this machine/.test(e.message));
    assert.deepEqual(w.said(), [], 'a 180-minute step: the command is not called (timeoutMin 120)');
    assert.equal(rig.here.length, 0);
    const out = await long(); // placed again by the rule: this machine
    assert.equal(out.result, 'ran here');
    assert.equal(rig.here.length, 1, 'the agent runs on this machine');
    rig.db.kv(`${PLACE}T-1#1`, 'remote');
    const far = await rig.agent.run({ db: rig.db, run: 'T-1#1', step: { id: 's2', timeout: 60 * 60 }, ticket: rig.db.ticket('T-1'), outputs: {} });
    assert.equal(far.result, 'added made-there.txt');
    assert.equal(JSON.parse(w.said()[0].slice(4)).timeout, '60', 'a 60-minute step goes there with --timeout 60');
    assert.equal(rig.here.length, 1, 'and no agent ran here for it');
  } finally { rig.done(); }
});

// Live, 2026-12-27: the checks of a pull request passed, the engine made its branch one commit (adapters/github.mjs oneCommit), and the next
// step pushed the old commits of the worktree back over it. Every check ran again, passed, and the same happened again, without end.
test('the one commit the engine made of a branch stays: the next step takes it and never pushes the old commits back', async () => {
  for (const main of ['same main', 'newer main']) {
    const w = world(), rig = agentRig(w, 'ok');
    try {
      const { branch } = await rig.go();
      const dir = rig.agent.dir({ run: 'T-1#1' }), ref = `refs/heads/${branch}`;
      const old = sh(w.origin, 'rev-parse', ref).trim();
      if (main === 'newer main') {
        writeFileSync(join(w.repo, 'later.txt'), 'later\n');
        sh(w.repo, 'add', '.'); sh(w.repo, 'commit', '-q', '-m', 'main moves on'); sh(w.repo, 'push', '-q', 'origin', 'HEAD:main');
      }
      sh(w.repo, 'fetch', '-q', 'origin');
      const tree = sh(w.repo, 'merge-tree', '--write-tree', old, 'origin/main').split('\n')[0].trim();
      const env = { ...process.env, GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) + 60} +0000` };
      const one = execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', 'commit-tree', tree, '-p', 'origin/main', '-m', 'one commit'], { cwd: w.repo, encoding: 'utf8', env }).trim();
      sh(w.repo, 'push', '-q', '--force', 'origin', `${one}:${ref}`);
      assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), old, `${main}: the worktree still holds the old commits`);
      await rig.agent.run({ db: rig.db, run: 'T-1#1', step: { id: 's2' }, ticket: rig.db.ticket('T-1'), outputs: {} });
      const now = sh(w.origin, 'log', '--format=%H', ref).split('\n');
      assert.ok(now.includes(one), `${main}: the one commit is still on the branch`);
      assert.ok(!now.includes(old), `${main}: no old commit came back`);
    } finally { rig.done(); }
  }
});

// Replays a run record: an earlier run left the ticket branch on the remote, cut from an older main, and the new run's worktree
// started again from fresh main. The two histories parted, and the step broke 4 times with "have parted; nothing is merged".
test('a ticket branch an earlier run left on the remote, parted from the fresh worktree, no longer stops the step', async () => {
  for (const left of ['merged', 'unmerged']) {
    const w = world();
    sh(w.repo, 'checkout', '-q', '-b', 'old');
    writeFileSync(join(w.repo, 'old.txt'), 'an earlier run\n');
    sh(w.repo, 'add', '.'); sh(w.repo, 'commit', '-q', '-m', 'an earlier run');
    sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
    sh(w.repo, 'checkout', '-q', 'main');
    // merged: main took the earlier run's change as a squash; unmerged: main moved on without it.
    if (left === 'merged') sh(w.repo, 'merge', '-q', '--squash', 'old');
    writeFileSync(join(w.repo, 'b.txt'), 'b\n');
    sh(w.repo, 'add', '.'); sh(w.repo, 'commit', '-q', '-m', 'main moves on');
    sh(w.repo, 'push', '-q', 'origin', 'HEAD:main');
    sh(w.repo, 'branch', '-q', '-D', 'old');
    sh(w.repo, 'fetch', '-q', 'origin');
    const rig = agentRig(w, 'ok');
    try {
      const out = await rig.go();
      assert.equal(out.status, 'done', `${left}: the run ends done, with no question`);
      assert.equal(out.blocked, undefined);
      const dir = rig.agent.dir({ run: 'T-1#1' });
      assert.ok(existsSync(join(dir, 'made-there.txt')), `${left}: the work made there came back`);
      assert.ok(existsSync(join(dir, 'b.txt')), `${left}: the worktree keeps fresh main`);
      assert.ok(existsSync(join(dir, 'old.txt')), `${left}: the earlier run's change is kept`);
      assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
      const lines = sh(dir, 'log', '--format=%s').split('\n');
      assert.equal(lines.filter(l => l === 'an earlier run').length, left === 'merged' ? 0 : 1, `${left}: a stale copy is replaced, unmerged work is merged in`);
    } finally { rig.done(); }
  }
});

// Replays a run record: an earlier run of the ticket pushed its work to the ticket branch, main then changed the same lines, and the
// new run's worktree started again from fresh main. The merge conflicts, and the step broke 4 times with "have parted; nothing is merged".
test('a ticket branch on the remote that conflicts with a fresh worktree: the earlier work goes on, and the run ends with no question', async () => {
  const w = world();
  sh(w.repo, 'checkout', '-q', '-b', 'old');
  writeFileSync(join(w.repo, 'a.txt'), 'the earlier run\n');
  sh(w.repo, 'commit', '-q', '-am', 'an earlier run'); sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  sh(w.repo, 'checkout', '-q', 'main'); sh(w.repo, 'branch', '-q', '-D', 'old');
  writeFileSync(join(w.repo, 'a.txt'), 'main\n');
  sh(w.repo, 'commit', '-q', '-am', 'main moves on'); sh(w.repo, 'push', '-q', 'origin', 'HEAD:main');
  sh(w.repo, 'fetch', '-q', 'origin');
  const rig = agentRig(w, 'ok');
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done', 'the run ends done');
    assert.equal(out.blocked, undefined, 'and asks the owner nothing');
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'the earlier run\n', 'the earlier run\'s work is kept');
    assert.ok(existsSync(join(dir, 'made-there.txt')), 'the work made there came back');
    assert.equal(sh(dir, 'status', '--porcelain').trim(), '', 'no merge is left half done');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
  } finally { rig.done(); }
});

// Replays a run record: a run on the other machine pushed its work to the ticket branch and was stopped; a later run here started
// again from fresh main, made commits of its own and was stopped before it pushed them. The next run, placed there, held both, the
// two conflict, and the step broke 4 times with "have parted, and their work conflicts". The newer work goes on, the other is kept.
test('a ticket branch on the remote whose work conflicts with work of the worktree\'s own: the newer work goes on, the other is kept, and the run ends with no question', async () => {
  for (const newer of ['worktree', 'remote']) {
    const w = world();
    const at = (s, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: w.repo, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: `${s} +0000`, GIT_AUTHOR_DATE: `${s} +0000` } });
    sh(w.repo, 'checkout', '-q', '-b', 'old');
    writeFileSync(join(w.repo, 'a.txt'), 'the earlier run\n');
    at(newer === 'worktree' ? 1_800_000_000 : 1_800_009_000, 'commit', '-q', '-am', 'the run there');
    sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
    sh(w.repo, 'checkout', '-q', 'main'); sh(w.repo, 'branch', '-q', '-D', 'old');
    // A stopped run left a local ticket branch with commits only this machine has; the new worktree carries on from it.
    sh(w.repo, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
    writeFileSync(join(w.repo, 'a.txt'), 'here only\n');
    at(1_800_005_000, 'commit', '-q', '-am', 'work only here');
    sh(w.repo, 'checkout', '-q', 'main');
    const there = sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim(), here = sh(w.repo, 'rev-parse', 'of/b-cd4a8a25abc2').trim();
    const rig = agentRig(w, 'ok');
    try {
      const out = await rig.go();
      assert.equal(out.status, 'done', `${newer}: the run ends done`);
      assert.equal(out.blocked, undefined, `${newer}: and asks the owner nothing`);
      const dir = rig.agent.dir({ run: 'T-1#1' });
      assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), newer === 'worktree' ? 'here only\n' : 'the earlier run\n', `${newer}: the newer work goes on`);
      assert.ok(existsSync(join(dir, 'made-there.txt')), `${newer}: the work made there came back`);
      assert.equal(sh(dir, 'status', '--porcelain').trim(), '', `${newer}: no merge is left half done`);
      assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
      const kept = newer === 'worktree' ? there : here;
      assert.equal(sh(w.repo, 'rev-parse', `refs/parted/of/b-cd4a8a25abc2/${kept.slice(0, 12)}`).trim(), kept, `${newer}: the other side's work is kept`);
    } finally { rig.done(); }
  }
});

test('a commit the other machine could not push: the step fails with the reason, and nothing closes it as already on main', async () => {
  for (const mode of ['unpushed', 'unnamed']) {
    const w = world(), rig = agentRig(w, mode);
    try {
      const e = await rig.go().catch(x => x);
      assert.ok(e instanceof Error, `${mode}: the step does not end done`);
      assert.equal(e.kind, 'fatal');
      assert.equal(e.final, true, 'no retry: the same push is refused again there');
      assert.match(e.failed.reason, /did not reach|named no commit/);
      assert.ok(e.failed.tried && e.failed.suggestion, 'the owner reads what was tried and what to do');
      if (mode === 'unpushed') assert.match(e.message, /[0-9a-f]{12}/, 'the commit the other machine kept is named');
      assert.ok(!existsSync(join(rig.agent.dir({ run: 'T-1#1' }), 'made-there.txt')), 'the worktree holds no work, so no later step may call it on main');
      assert.equal(JSON.parse(w.said()[0].slice(4)).told, true, 'the agent there was told to push and name its commit');
    } finally { rig.done(); }
  }
});

test('a build whose branch moved and whose typed commit id has a right start and a wrong rest passes, with the branch head as its commit', async () => {
  const w = world(), rig = agentRig(w, 'mistyped');
  try {
    const out = await rig.agent.run({ db: rig.db, run: 'T-1#1', runbook: BUILD, step: BUILD.steps[0], ticket: rig.db.ticket('T-1'), outputs: {} });
    assert.equal(out.status, 'done');
    assert.equal(out.commit, sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim(), 'the head of the fetched branch is the commit');
  } finally { rig.done(); }
});

test('a step that left the branch where it was and named an id with the head\'s first 7 characters and a wrong rest passes, with the head as its commit', async () => {
  const w = world(), rig = agentRig(w, 'headtyped');
  try {
    const out = await rig.agent.run({ db: rig.db, run: 'T-1#1', runbook: REVIEW, step: REVIEW.steps[0], ticket: rig.db.ticket('T-1'), outputs: {} });
    assert.equal(out.status, 'done');
    const head = sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim();
    assert.equal(head, sh(w.origin, 'rev-parse', 'refs/heads/main').trim(), 'the branch did not move');
    assert.equal(out.commit, head, 'the head of the branch is the commit');
  } finally { rig.done(); }
});

test('a job there that made no commit and says so ends done: the branch did not move and nothing was left there', async () => {
  const w = world(), rig = agentRig(w, 'none');
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done');
    assert.equal(out.commit, null);
  } finally { rig.done(); }
});

// Live, 2026-12-22: the review of an outcome with a repository of its own ran on a burst cell, ended done, and was thrown away
// for "no new commit, and the agent there named no commit"; the owner was asked "Try again, or drop it?".
const REVIEW = { id: 'review', steps: [{ id: 'review', kind: 'agent', index: 'index/review.md' }, { id: 'apply', kind: 'code', run: 'outcome.apply' }] };
const BUILD = { id: 'build', steps: [{ id: 's1', kind: 'agent', index: 'index/build.md' }, { id: 'push', kind: 'code', run: 'github.push' }] };

test('a review on another machine that ends done with no commit field is applied, and no question opens', async () => {
  const w = world(), rig = agentRig(w, 'review');
  try {
    const applied = [];
    const res = await runJob(rig.db, { run: 'T-1#1', runbook: REVIEW, ticket: rig.db.ticket('T-1'), adapters: { agent: rig.agent }, code: { 'outcome.apply': ({ outputs }) => { applied.push(outputs.review); return 'applied'; } } });
    assert.equal(res.state, 'done', JSON.stringify(res));
    assert.deepEqual(applied.map(o => [o.status, o.result]), [['done', 'every line is met']], 'the verdict is applied');
    assert.deepEqual(rig.db.openQuestionIds(), [], 'no question opens');
    assert.deepEqual(w.said().filter(l => l.startsWith('run ')).length, 1, 'one job, not sent again');
    assert.deepEqual(rig.here, [], 'no agent ran on this machine');
  } finally { rig.done(); }
});

test('a commit a review on another machine names that the branch does not hold still fails the step', async () => {
  const w = world(), rig = agentRig(w, 'unpushed');
  try {
    const e = await rig.agent.run({ db: rig.db, run: 'T-1#1', runbook: REVIEW, step: REVIEW.steps[0], ticket: rig.db.ticket('T-1'), outputs: {} }).catch(x => x);
    assert.ok(e instanceof Error, 'the step does not end done');
    assert.match(e.failed.reason, /did not reach the branch/);
  } finally { rig.done(); }
});

test('a build on another machine that ends done with no commit field and an unmoved branch goes back once, then fails with the reason', async () => {
  const w = world(), rig = agentRig(w, 'unnamed');
  try {
    const e = await rig.agent.run({ db: rig.db, run: 'T-1#1', runbook: BUILD, step: BUILD.steps[0], ticket: rig.db.ticket('T-1'), outputs: {} }).catch(x => x);
    assert.ok(e instanceof Error, 'the step does not end done');
    assert.deepEqual(w.said().map(l => l.split(' ')[0]), ['run', 'run', 'again'], 'the step went back once for the commit, and no more');
    assert.equal(e.kind, 'fatal');
    assert.equal(e.final, true);
    assert.match(e.failed.reason, /came back from the other machine with no new commit, and the agent there named no commit/);
  } finally { rig.done(); }
  // A build that names its commit when it is asked ends done: one more job, and no failure.
  const w2 = world(), named = agentRig(w2, 'forgot');
  try {
    const out = await named.agent.run({ db: named.db, run: 'T-1#1', runbook: BUILD, step: BUILD.steps[0], ticket: named.db.ticket('T-1'), outputs: {} });
    assert.deepEqual([out.status, out.commit], ['done', null]);
    assert.deepEqual(w2.said().map(l => l.split(' ')[0]), ['run', 'run', 'again']);
  } finally { named.done(); }
});

test('a step on a burst cell that is stopped here leaves that cell unused, since its job may still run there; a step that ends there frees it', async () => {
  const w = world(), rig = agentRig(w, 'hang');
  try {
    const cell = { id: 'cell-1', state: 'up', url: 'https://cell-1.example.invalid', startedAt: 1, upAt: 1, idleSince: null, run: 'T-1#1' };
    rig.db.kv(`${CELL}cell-1`, JSON.stringify(cell));
    rig.db.kv(`${PLACE}T-1#1`, 'burst:cell-1');
    const stop = new AbortController();
    const going = rig.agent.run({ db: rig.db, run: 'T-1#1', step: { id: 's1' }, ticket: rig.db.ticket('T-1'), outputs: {}, signal: stop.signal }).catch(e => e);
    assert.ok(await until(() => w.said().some(l => l.startsWith('run '))), w.said().join('\n'));
    const open = rig.db.kv(`${JOB}cell-1`);
    stop.abort();
    assert.equal(open, JSON.stringify('T-1#1'), 'the job is open on the cell while the call runs');
    assert.equal((await going).aborted, true);
    // The job runner's cancel reaches only the production host: the cell still runs the job, so it takes no new run.
    assert.equal(JSON.parse(rig.db.kv(`${CELL}cell-1`)).state, 'dead');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), null, 'the run is placed again');
    assert.equal(freeCell(rig.db), null);
  } finally { rig.done(); }
  // A job that ends there with an answer closes its mark: the cell is free for the next run.
  const w2 = world(), ok = agentRig(w2, 'ok');
  try {
    ok.db.kv(`${CELL}cell-2`, JSON.stringify({ id: 'cell-2', state: 'up', url: 'https://cell-2.example.invalid', startedAt: 1, upAt: 1, idleSince: null, run: 'T-1#1' }));
    ok.db.kv(`${PLACE}T-1#1`, 'burst:cell-2');
    assert.equal((await ok.go()).status, 'done');
    assert.equal(ok.db.kv(`${JOB}cell-2`), null);
    assert.equal(JSON.parse(ok.db.kv(`${CELL}cell-2`)).state, 'up');
  } finally { ok.done(); }
});

test('a step placed on a Railway cell with no address, or held by another run, is sent nowhere and is placed again', async () => {
  for (const [name, cell] of [['gone', null], ['starting', { state: 'starting', url: null }], ['another run', { state: 'up', url: 'https://cell-1.example.invalid', run: 'O-1#1' }]]) {
    const w = world(), rig = agentRig(w, 'ok');
    try {
      if (cell) rig.db.kv(`${CELL}cell-1`, JSON.stringify({ id: 'cell-1', startedAt: 1, upAt: 1, idleSince: null, ...cell }));
      rig.db.kv(`${PLACE}T-1#1`, 'burst:cell-1');
      const e = await rig.go().catch(x => x);
      assert.deepEqual(w.said(), [], `${name}: no job goes to the other machine`);
      assert.deepEqual([e.kind, e.remote], ['transient', true], name);
      assert.match(e.message, /the burst cell cell-1 is gone or held by another run/);
      assert.equal(rig.db.kv(`${PLACE}T-1#1`), null, `${name}: the run is placed again`);
    } finally { rig.done(); }
  }
});

// The job receiver of this machine (remoteSlots.receiver): the run has a local slot and no place mark; the other machine's command would fail.
const receiverRig = (w, mode, answer, set = {}) => {
  const rig = agentRig(w, mode, answer, undefined, { cmd: ['false'], receiver: { cmd: w.cmd }, ...set });
  rig.db.kvDelete(`${PLACE}T-1#1`);
  return rig;
};

test('the receiver of this machine: a step of a run in a local slot goes to it, its commits come back, and the slot stays a local one', async () => {
  const w = world(), rig = receiverRig(w, 'ok');
  try {
    const out = await rig.go();
    assert.equal(out.result, 'added made-there.txt');
    assert.deepEqual(rig.here, [], 'the engine started no agent itself');
    assert.ok(existsSync(join(rig.agent.dir({ run: 'T-1#1' }), 'made-there.txt')));
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), null);
    assert.equal(rig.db.kv(`${DIRECT}T-1#1`), null);
  } finally { rig.done(); }
});

test('the receiver of this machine has no limit of its own: a 180-minute step runs there with its own limit and its agent is told long-run is there', async () => {
  const w = world(), rig = receiverRig(w, 'ok');
  process.env.FAKE_HAS = '1';
  try {
    const out = await rig.agent.run({ db: rig.db, run: 'T-1#1', step: { id: 's1', timeout: 180 * 60 }, ticket: rig.db.ticket('T-1'), outputs: {} });
    assert.equal(out.status, 'done');
    assert.equal(JSON.parse(w.said().find(l => l.startsWith('run ')).slice(4)).timeout, '180', 'no 120-minute stop');
    assert.match(w.said().find(l => l.startsWith('has ')), /long-run/, 'the agent is told long-run is there');
    assert.equal(rig.db.kv(`${DIRECT}T-1#1`), null);
  } finally { delete process.env.FAKE_HAS; rig.done(); }
});

test('the receiver of this machine: a step with no limit of its own is not stopped at 120 minutes, and the other places keep their cap', () => {
  assert.equal(jobMinutes(0, null), NO_LIMIT_MIN, 'no step limit: the longest job of the receiver');
  assert.equal(jobMinutes(9 * 3_600_000, null), 540, 'a 9-hour step: 540 minutes');
  assert.equal(jobMinutes(9 * 3_600_000, 120), 120, 'a Railway cell or the other machine still stops at timeoutMin');
  assert.equal(jobMinutes(0, 120), 120);
});

test('the receiver of this machine: a step the engine alone can host is started by the engine', async () => {
  const cases = {
    'a need by name': r => r.db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'Add a file', body: 'b', labels: ['needs:signed-in-browser'] }),
    'an earlier failure there': r => r.db.kv(`${DIRECT}T-1#1`, 'it failed'),
    'a receiver that is down': r => r.db.kv(RECEIVER_DOWN, r.now() + 1000),
    'a branch to rewrite': r => r.db.addEntry({ ticket: 'T-1', kind: 'instruction', key: 'i1', body: { text: 'rebase', rewrites: true } }),
  };
  for (const [name, set] of Object.entries(cases)) {
    const w = world(), rig = receiverRig(w, 'ok');
    try {
      set(rig);
      assert.equal((await rig.go()).result, 'ran here', name);
      assert.equal(w.said().filter(l => l.startsWith('run ')).length, 0, name);
    } finally { rig.done(); }
  }
});

test('the receiver of this machine takes no job: the step goes on here with no try charged, and the other machine is not held', async () => {
  const w = world(), rig = receiverRig(w, 'closed');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient');
    assert.equal(e.retryAt, rig.now());
    assert.equal(rig.db.kv(DOWN), null, 'the other machine still takes runs');
    assert.equal(Number(rig.db.kv(RECEIVER_DOWN)), rig.now() + 300_000);
    assert.equal((await rig.go()).result, 'ran here');
  } finally { rig.done(); }
});

test('the receiver of this machine: a job that failed is tried next by the engine, and a stop cancels the job there', async () => {
  let w = world(), rig = receiverRig(w, 'fail');
  try {
    assert.match((await rig.go().catch(x => x)).message, /model call failed/);
    assert.ok(rig.db.kv(`${DIRECT}T-1#1`));
    assert.equal(rig.db.kv(FAILS), null, 'it counts as no failure of the other machine');
    assert.equal((await rig.go()).result, 'ran here');
  } finally { rig.done(); }
  w = world(); rig = receiverRig(w, 'hang');
  try {
    const stop = new AbortController();
    const p = rig.agent.run({ db: rig.db, run: 'T-1#1', step: { id: 's1' }, ticket: rig.db.ticket('T-1'), outputs: {}, signal: stop.signal }).catch(x => x);
    assert.ok(await until(() => w.said().some(l => l.startsWith('run '))));
    await until(() => /job abc12345/.test(JSON.stringify(rig.db.run('T-1#1'))), 2000);
    stop.abort();
    assert.ok((await p).aborted);
    assert.ok(await until(() => w.said().includes('cancel abc12345')));
    assert.equal(JSON.parse(rig.db.kv('stopped:T-1#1')).cell, RECEIVER);
    assert.equal(rig.db.kv(`${DIRECT}T-1#1`), null, 'a stop is no fault of the receiver');
  } finally { rig.done(); }
});

test('the receiver of this machine: a job that says it needs the signed-in browser fails the run here, it goes to the next place, and nobody is asked', async () => {
  const w = world(), rig = receiverRig(w, 'browser');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.lacks, true, e.message);
    assert.match(e.message, /^this machine could not run this step .*so the run goes to the other machine$/);
    assert.deepEqual(failedAt(rig.db, 'T-1#1').map(f => f.at), ['here']);
    assert.equal(rig.db.entries('T-1', 'question').length, 0);
  } finally { rig.done(); }
});

test('a job the other machine does not take: the run loses its place, placements hold, and the step waits as a fault that charges no try', async () => {
  const w = world(), rig = agentRig(w, 'busy');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient');
    assert.equal(e.remote, true);
    assert.equal(e.retryAt, rig.now());
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), null);
    assert.equal(Number(rig.db.kv(DOWN)), rig.now() + 300_000);
    // Placed again as a local run, the same step runs here.
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.deepEqual(rig.here, ['claude']);
  } finally { rig.done(); }
});

test('a hold keeps the reason line the command gave, and GET /api/cells carries it while the hold lasts', async () => {
  const w = world(), rig = agentRig(w, 'busy');
  try {
    await rig.go().catch(x => x);
    const view = cellView(rig.db, { remote: remoteOf({ cmd: w.cmd, slots: 1, repos: ['r'] }), total: 2 });
    assert.equal(view.remoteDownUntil, rig.now() + 300_000);
    assert.equal(view.remoteDownReason, '[runner] lane=none reason=no account has room');
  } finally { rig.done(); }
});

// Each try places the run there again, as the next tick would once the hold ends.
const holdThere = async rig => { rig.db.kv(`${PLACE}T-1#1`, 'remote'); return rig.go().catch(x => x); };
const downAlarms = db => db.alarms().filter(a => a.key === 'engine:remote-down');

test('holds for a short outage raise no alarm, however many: a hold once it has taken no job for longer than downSec raises one with the reason; a finished step there closes it', async () => {
  const w = world(), rig = agentRig(w, 'closed');
  try {
    for (let i = 0; i < 5; i++) await holdThere(rig);
    // The card's 120 characters say where the step goes and why: the job service part of the runner's line, never a Node warning
    // before it (live, 2026-12-23).
    const e = await holdThere(rig);
    assert.match(String(e.message).slice(0, 120), /^the other machine took no job, so it runs here: the job service is unreachable \(ECONNREFUSED\); \[runner\] lane=none/);
    assert.doesNotMatch(rig.db.kv(DOWN_WHY), /node:|Warning/);
    rig.wait(300_000);
    await holdThere(rig);
    assert.equal(downAlarms(rig.db).length, 0, 'out for exactly downSec: no alarm yet');
    rig.wait(20_000);
    await holdThere(rig);
    assert.equal(downAlarms(rig.db).length, 1, 'out for longer than downSec: one alarm');
    assert.match(downAlarms(rig.db)[0].text, /has taken no job for 5 minutes: .*the job service is unreachable \(ECONNREFUSED\)/);
    rig.wait(300_000);
    await holdThere(rig);
    assert.deepEqual(downAlarms(rig.db).map(a => a.count), [1], 'a later hold raises no second alarm');
    process.env.FAKE_MODE = 'ok';
    rig.db.kv(`${PLACE}T-1#1`, 'remote');
    assert.equal((await rig.go()).result, 'added made-there.txt');
    assert.equal(downAlarms(rig.db).length, 0, 'a finished step there closes the alarm');
    assert.equal(JSON.parse(rig.db.alarmRows().find(a => a.key === "engine:remote-down").recovered_at).length, 1, "one recovery is kept: the line that says it is back");
    assert.equal(rig.db.kv(OUT), null);
  } finally { rig.done(); }
});

test('an outage that ends within downSec raises nothing, and the count starts again after it', async () => {
  const w = world(), rig = agentRig(w, 'closed');
  try {
    await holdThere(rig);
    rig.wait(200_000);
    process.env.FAKE_MODE = 'ok';
    rig.db.kv(`${PLACE}T-1#1`, 'remote');
    assert.equal((await rig.go()).result, 'added made-there.txt');
    assert.equal(rig.db.kv(OUT), null, 'the count is gone');
    process.env.FAKE_MODE = 'closed';
    rig.wait(200_000);
    await holdThere(rig);
    assert.equal(downAlarms(rig.db).length, 0, 'one hold after the finished step raises nothing');
    // A hold long after the last one, with no work there between them, starts a new count too.
    rig.wait(601_000);
    await holdThere(rig);
    assert.equal(downAlarms(rig.db).length, 0, 'no work went there for 10 minutes: nothing says it was out');
  } finally { rig.done(); }
});

test('a machine that does not answer at all (the job runner exits 5): its failures hold it, and once out for longer than downSec, one alarm', async () => {
  const w = world(), rig = agentRig(w, 'unreachable');
  try {
    // Each failed run's next try runs here (the next test), so each failure there is a run placed there anew.
    for (let i = 0; i < FAILS_IN_ROW; i++) { const e = await holdThere(rig); assert.equal(e.remote, true, e.message); }
    assert.equal(Number(rig.db.kv(DOWN)), rig.now() + 300_000, 'no new run goes there');
    assert.equal(downAlarms(rig.db).length, 0);
    rig.wait(330_000);
    await holdThere(rig);
    assert.equal(downAlarms(rig.db).length, 1, 'out for longer than downSec: one alarm');
    assert.match(downAlarms(rig.db)[0].text, /has taken no job for 6 minutes: .*UND_ERR_CONNECT_TIMEOUT/);
    process.env.FAKE_MODE = 'ok';
    rig.db.kv(`${PLACE}T-1#1`, 'remote');
    assert.equal((await rig.go()).result, 'added made-there.txt');
    assert.equal(downAlarms(rig.db).length, 0, 'back: the alarm is closed');
  } finally { rig.done(); }
});

test('a job with no answer (exit 5): the next try asks for the old job, then goes there again as a new request; after two it runs at the next place with no try charged; the reason is not the lane line', async () => {
  const w = world(), rig = agentRig(w, 'unreachable');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.remote, true);
    assert.equal(e.retryAt, rig.now(), 'tried again at once: a fault with its own retry time charges no try');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote', 'the first no answer keeps the place: the step may go there again');
    // The card shows the first 120 characters (src/router.mjs waitWhy): they say what happened and where the step goes.
    // Live, 2026-12-22: the card held only the engine's own words, cut before the job runner's reason.
    assert.match(e.message.slice(0, 120), /^the other machine gave no answer, so the next try asks if its job is still there: \[runner\] settled: no answer/);
    assert.match(e.message, /still there: \[runner\] settled: no answer from the job service/, 'the job runner\'s lane line is left out');
    const e2 = await rig.go().catch(x => x);
    assert.match(e2.message.slice(0, 120), /^the other machine gave no answer 2 times, so the next try runs at the next place: \[runner\] settled: no answer/);
    assert.match(moved(rig.db, 'T-1#1'), /^other: /, 'two tries with no answer: the run failed on the other machine');
    assert.equal((await rig.go()).result, 'ran here');
    assert.deepEqual(rig.here, ['claude']);
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 2, 'two requests there, no third');
  } finally { rig.done(); }
});

test('a run whose request got no answer is cancelled and started again: the new run is a new request and is sent to the other machine', async () => {
  const w = world(), rig = agentRig(w, 'noanswer');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.settled, true, e.message);
    rig.again('T-1#2');
    const out = await rig.go('T-1#2');
    assert.equal(out.status, 'done', out.result);
    assert.deepEqual(rig.here, [], 'the new run ran on the other machine');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 2, 'two requests were sent, none answered from the store');
    assert.equal(rig.db.kv(FAILS), null);
  } finally { rig.done(); }
});

test('the same run, no answer and the old job gone: the step goes there again as a new request; with the old job still running, nothing is sent', async () => {
  const w = world(), rig = agentRig(w, 'noanswer');
  try {
    process.env.FAKE_RUNNING = '1';
    await rig.go().catch(x => x);
    const wait = await rig.go().catch(x => x);
    assert.equal(wait.waitsFor, 'abc12345', wait.message);
    assert.match(wait.message, /still runs on the other machine, so the step waits for it/);
    assert.equal(wait.retryAt, rig.now() + 30_000);
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'no second job for the ticket while the first runs there');
    assert.ok(w.said().includes('status abc12345'));
    delete process.env.FAKE_RUNNING;
    const out = await rig.go();
    assert.equal(out.status, 'done', out.result);
    assert.deepEqual(rig.here, []);
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 2);
  } finally { rig.done(); }
});

test('answers the job runner gave again from its store are no failure of the other machine: three in a row hold nothing', () => {
  const db = open(':memory:', { now: () => 1e12 });
  const replay = Object.assign(new Error('the job on the other machine failed (exit 5): [poolshark] settled: an identical request settled at 2026-12-22T19:42:26.331Z'), { kind: 'transient', remote: true, settled: true });
  for (let i = 0; i < FAILS_IN_ROW + 2; i++) farFailed(db, `T-${i}#1`, replay, 300, `of/T-${i}`);
  assert.equal(db.kv(DOWN), null, 'the other machine is not paused');
  assert.equal(db.kv(FAILS), null, 'and the replays are not counted');
});

test('the job runner\'s lane line alone is still the reason', async () => {
  const w = world();
  sh(w.repo, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2');
  const call = { cmd: w.cmd, cwd: w.repo, repo: 'r', branch: 'of/b-cd4a8a25abc2', prompt: 'p', timeoutMs: 600_000, env: { ...w.env('unreachable'), FAKE_MODE: 'laneOnly' } };
  await assert.rejects(remoteCall(call), e => /\(exit 7\): \[runner\] lane=remote account=service model=default cost=not reported$/.test(e.message));
});

test('a job for a repository the other machine does not hold: the card gives the refusal\'s own words, this run goes to the next place, and the ticket is not held', async () => {
  const w = world(), rig = agentRig(w, 'rejected');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.retryAt, rig.now(), 'tried again at once');
    assert.match(e.message, /the job service rejected the job: repo must be one of alpha, beta, gamma/);
    assert.doesNotMatch(e.message, /no lane/);
    // The words are the job service's own line: no lane line before it, and no repository named as the thing lacked.
    assert.equal(e.message, 'the other machine could not run this step (its job was refused: [runner] job failed: the job service rejected the job: repo must be one of alpha, beta, gamma), so the run goes to this machine');
    assert.match(moved(rig.db, 'T-1#1'), /^other: its job was refused: \[runner\] job failed: the job service rejected the job: repo must be one of alpha/, 'this run goes to the next place');
    assert.equal(placeRun(rig.db, rig.db.ticket('T-1'), { remote: remoteOf({ cmd: ['x'], slots: 1, repos: ['r'] }), total: 3 }), 'remote', 'its next run may go there');
    assert.equal(rig.db.kv(DOWN), null, 'the other machine still takes the other tickets');
    assert.equal(rig.db.kv(OUT), null);
  } finally { rig.done(); }
});

// Replays a run record: an outcome review of a repository that was archived on GitHub was placed on the other machine. The branch
// it pushes first was refused ("This repository was archived so it is read-only", a 403), and the step broke 4 times alike.
test('a run placed there for an archived repository fails there, runs its step at the next place and asks nobody', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  const archived = 'git exited 128: remote: This repository was archived so it is read-only.\nfatal: unable to access \'https://github.com/someone/old-tool.git/\': The requested URL returned error: 403';
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'] },
    run: async (cmd, args, o) => {
      if (cmd !== 'git') { rig.here.push(cmd); rig.prompts.push(o?.input); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
      if (args.includes('push')) throw Object.assign(new Error(archived), { code: 128 });
      return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
    } });
  try {
    const go = () => agent.run({ db: rig.db, run: 'T-1#1', step: { id: 'review' }, ticket: rig.db.ticket('T-1'), outputs: {} });
    await assert.rejects(go(), e => e.lacks === true && e.blocked === undefined && /so the run goes to this machine/.test(e.message));
    assert.deepEqual(rig.here, [], 'no agent started before the run is placed again');
    const out = await go();
    assert.equal(out.status, 'done', 'no fault and no question to the owner');
    assert.equal(out.result, 'ran here');
    assert.deepEqual(w.said(), [], 'no job went to the other machine');
    assert.deepEqual(rig.here, ['claude'], 'the agent ran on this machine');
    assert.match(moved(rig.db, 'T-1#1'), /^other: .*archived/, 'the run failed on the other machine');
  } finally { rig.done(); }
});

// Replays a run record: the branch push before a step goes to the other machine was refused by the push screen, and the step broke
// 4 times alike (the send-back went to an agent that never started). The step now runs here, where the build can write the text another way.
test('a run placed there whose first push the screen refuses fails there, runs its step at the next place and asks nobody', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  const refused = 'git exited 1: spillproof pre-push: no settings file: private patterns not checked\nspillproof pre-push: refused: private-word x1\nspillproof pre-push: the file and line of each finding are in the private findings record on this machine\nerror: failed to push some refs';
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'] },
    run: async (cmd, args, o) => {
      if (cmd !== 'git') { rig.here.push(cmd); rig.prompts.push(o?.input); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
      if (args.includes('push')) throw Object.assign(new Error(refused), { code: 1, faultCause: 'push-screen-refused', sendBack: 'The push screen refused the branch.' });
      return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
    } });
  try {
    const go = () => agent.run({ db: rig.db, run: 'T-1#1', step: { id: 'make' }, ticket: rig.db.ticket('T-1'), outputs: {} });
    await assert.rejects(go(), e => e.lacks === true && e.blocked === undefined && /so the run goes to this machine/.test(e.message));
    const out = await go();
    assert.equal(out.status, 'done', 'no fault and no question to the owner');
    assert.deepEqual(w.said(), [], 'no job went to the other machine');
    assert.notEqual(moved(rig.db, 'T-1#1'), null, 'the run stays here');
  } finally { rig.done(); }
});

// A rig whose push is the test's own: `onPush(args)` throws to refuse it, else the push is made. No added line holds a finding, unless
// `words` are given: then the added lines are read from the branch itself.
const pushRig = (w, onPush, words = null) => {
  const rig = agentRig(w, 'ok');
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'] }, ...(words && { words: async () => words }),
    run: async (cmd, args, o) => {
      if (cmd !== 'git') { rig.here.push(cmd); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
      if (args.includes('push')) onPush(args);
      if (!words && args.includes('diff') && args.includes('-U0')) return '';
      return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
    } });
  const go = () => agent.run({ db: rig.db, run: 'T-1#1', step: { id: 'make' }, ticket: rig.db.ticket('T-1'), outputs: {} });
  return { ...rig, agent, go };
};
const screenRefusal = text => Object.assign(new Error(text), { code: 1, faultCause: 'push-screen-refused' });

test('a run that fell here for a refused branch is offered the other Mac again only after a new commit with no edits left over', async () => {
  const w = world(), rig = pushRig(w, () => { throw screenRefusal('the push screen refused the branch'); });
  try {
    await assert.rejects(rig.go(), e => e.lacks === true);
    const dir = rig.agent.dir({ run: 'T-1#1' }), head = sh(dir, 'rev-parse', 'HEAD').trim();
    assert.deepEqual(failedAt(rig.db, 'T-1#1').map(f => [f.at, f.head]), [['other', head]], 'the refusal holds the head of the branch');
    assert.equal((await rig.go()).status, 'done', 'the same head runs here');
    writeFileSync(join(dir, 'a.txt'), 'written another way\n'); sh(dir, 'commit', '-q', '-am', 'write it another way');
    writeFileSync(join(dir, 'a.txt'), 'not committed yet\n');
    assert.equal((await rig.go()).status, 'done', 'edits no commit holds keep the step here');
    assert.equal(failedAt(rig.db, 'T-1#1').length, 1);
    sh(dir, 'commit', '-q', '-am', 'the rest of it');
    await assert.rejects(rig.go(), e => e.kind === 'transient' && e.remote === true && e.retryAt === rig.now());
    assert.deepEqual(failedAt(rig.db, 'T-1#1'), [], 'the other Mac is offered again');
    assert.equal(rig.here.length, 2, 'no agent ran at the step that only offered the place');
  } finally { rig.done(); }
});

test('a run refused for text of its branch is offered the other Mac again only once a new commit has taken that text out', async () => {
  const w = world();
  let pushes = 0;
  const rig = pushRig(w, args => {
    if (++pushes > 1) return;
    const dir = args[args.indexOf('-C') + 1];
    writeFileSync(join(dir, 'note.txt'), 'zebra-marker-text\n'); sh(dir, 'add', 'note.txt'); sh(dir, 'commit', '-q', '-m', 'add a note');
    throw screenRefusal('git exited 1: spillproof pre-push: refused: private-word x1\nerror: failed to push some refs');
  }, [/zebra-[a-z]+-text/]);
  try {
    await assert.rejects(rig.go(), e => e.lacks === true);
    assert.deepEqual(failedAt(rig.db, 'T-1#1').map(f => [f.at, f.screened]), [['other', true]]);
    const dir = rig.agent.dir({ run: 'T-1#1' });
    writeFileSync(join(dir, 'other.txt'), 'more work\n'); sh(dir, 'add', 'other.txt'); sh(dir, 'commit', '-q', '-m', 'more work');
    assert.equal((await rig.go()).status, 'done', 'the text is still there: the step runs here and the ticket is not stopped');
    assert.equal(failedAt(rig.db, 'T-1#1').length, 1);
    writeFileSync(join(dir, 'note.txt'), 'a plain note\n'); sh(dir, 'commit', '-q', '-am', 'write it another way');
    await assert.rejects(rig.go(), e => e.kind === 'transient' && e.remote === true && e.retryAt === rig.now());
    assert.deepEqual(failedAt(rig.db, 'T-1#1'), []);
    assert.equal(rig.here.length, 1);
  } finally { rig.done(); }
});

test('a branch refused only for text main holds is made flat, pushed again at once, and the step runs on the other Mac', async () => {
  const w = world();
  let pushes = 0;
  const rig = pushRig(w, () => { if (++pushes === 1) throw screenRefusal('git exited 1: spillproof pre-push: refused: private-word x26\nerror: failed to push some refs'); });
  try {
    const out = await rig.go();
    assert.equal(out.result, 'added made-there.txt');
    assert.equal(pushes, 2);
    assert.match(rig.db.kv('refused-push:T-1:flat'), /^[0-9a-f]{40}$/);
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1);
    assert.deepEqual(rig.here, []);
    assert.deepEqual(failedAt(rig.db, 'T-1#1'), []);
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote');
  } finally { rig.done(); }
});

test('the first refusal of the engine\'s push reaches the agent with the rule, file and line, and a second refusal of the same finding stops the ticket', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  const SECRET = 'zebra-marker-text';
  const refused = 'git exited 1: spillproof pre-push: refused: private-word x1\nerror: failed to push some refs';
  const diff = `diff --git a/src/a.mjs b/src/a.mjs\n--- a/src/a.mjs\n+++ b/src/a.mjs\n@@ -3,0 +4,1 @@\n+const x = '${SECRET}';\n`;
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'] }, words: async () => [/zebra-[a-z]+-text/],
    run: async (cmd, args, o) => {
      if (cmd !== 'git') { rig.here.push(cmd); rig.prompts.push(o?.input); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
      if (args.includes('push')) throw Object.assign(new Error(refused), { code: 1, faultCause: 'push-screen-refused' });
      if (args.includes('diff') && args.includes('-U0')) return diff;
      return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
    } });
  try {
    const go = run => agent.run({ db: rig.db, run, step: { id: 'make' }, ticket: rig.db.ticket('T-1'), outputs: {} });
    await assert.rejects(go('T-1#1'), e => e.lacks === true);
    const told = rig.db.kv('pushfaults:T-1');
    assert.match(told, /private-words in src\/a\.mjs line 4/);
    assert.ok(!told.includes(SECRET), 'no private text in the brief');
    await go('T-1#1');
    assert.match(String(rig.prompts.at(-1)), /private-words in src\/a\.mjs line 4/);
    assert.ok(!rig.prompts.join('\n').includes(SECRET), 'no private text in the prompt: ' + rig.prompts.join('').split(SECRET).map(p => p.slice(-150)).join('<<>>'));
    rig.db.moveRun('T-1#1', ['running'], 'cancelled'); assert.ok(rig.db.startRun({ id: 'T-1#2', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' })); rig.db.kv(`${PLACE}T-1#2`, 'remote');
    const again = await go('T-1#2').catch(e => e);
    assert.equal(again.kind, 'fatal');
    assert.match(again.message, /refused the same findings twice \(private-words in src\/a\.mjs line 4\)/);
    assert.ok(!again.message.includes(SECRET), 'no private text in the stop');
    assert.equal(rig.here.length, 1, 'no further try ran');
  } finally { rig.done(); }
});

test('a push the screen refuses twice for text that only main holds goes on here with no fault and no question to the owner', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  const refused = 'git exited 1: spillproof pre-push: refused: private-word x26\nerror: failed to push some refs';
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'] }, words: async () => [/zebra-[a-z]+-text/],
    run: async (cmd, args, o) => {
      if (cmd !== 'git') { rig.here.push(cmd); rig.prompts.push(o?.input); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
      if (args.includes('push')) throw Object.assign(new Error(refused), { code: 1, faultCause: 'push-screen-refused' });
      if (args.includes('diff') && args.includes('-U0')) return '';
      return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
    } });
  try {
    const go = run => agent.run({ db: rig.db, run, step: { id: 'make' }, ticket: rig.db.ticket('T-1'), outputs: {} });
    await assert.rejects(go('T-1#1'), e => e.lacks === true);
    await go('T-1#1');
    rig.db.moveRun('T-1#1', ['running'], 'cancelled'); assert.ok(rig.db.startRun({ id: 'T-1#2', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' })); rig.db.kv(`${PLACE}T-1#2`, 'remote');
    assert.match(rig.db.kv('refused-push:T-1:flat'), /^[0-9a-f]{40}$/, 'the first refusal made the branch one commit on top of main, and told the agent nothing');
    assert.equal(rig.db.kv('refused-push:T-1'), null);
    const second = await go('T-1#2').catch(e => e);
    assert.notEqual(second.kind, 'fatal', 'a refusal after the branch was made flat is tried once more');
    rig.db.moveRun('T-1#2', ['running'], 'cancelled'); assert.ok(rig.db.startRun({ id: 'T-1#3', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' })); rig.db.kv(`${PLACE}T-1#3`, 'remote');
    const again = await go('T-1#3').catch(e => e);
    assert.notEqual(again.kind, 'fatal', 'text only main holds never stops the ticket');
    assert.notEqual(again.faultCause, 'push-screen-main-text');
    assert.equal(rig.db.kv('pushfaults:T-1'), null, 'the agent is told nothing it cannot change');
  } finally { rig.done(); }
});

// Replays a run record: the refusal came from the name of a file of the branch, with no added line holding text. The agent is told the file
// and goes on here; the run ends with no fault and no question.
test('a push refused for the name of a changed file reaches the agent with that file and does not stop as main text', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  const refused = 'git exited 1: spillproof pre-push: refused: private-word x1\nerror: failed to push some refs';
  const diff = 'diff --git a/docs/zebra-marker-text.md b/docs/zebra-marker-text.md\n--- /dev/null\n+++ b/docs/zebra-marker-text.md\n@@ -0,0 +1 @@\n+clean\n';
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'] }, words: async () => [/zebra-[a-z]+-text/],
    run: async (cmd, args, o) => {
      if (cmd !== 'git') { rig.here.push(cmd); rig.prompts.push(o?.input); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
      if (args.includes('push')) throw Object.assign(new Error(refused), { code: 1, faultCause: 'push-screen-refused' });
      if (args.includes('diff') && args.includes('-U0')) return diff;
      return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
    } });
  try {
    const go = run => agent.run({ db: rig.db, run, step: { id: 'make' }, ticket: rig.db.ticket('T-1'), outputs: {} });
    await assert.rejects(go('T-1#1'), e => e.lacks === true);
    assert.match(rig.db.kv('pushfaults:T-1'), /private-words in docs\/zebra-marker-text\.md line 0/);
    assert.equal(rig.db.kv('refused-push:T-1:flat'), null, 'a finding of the branch is never flattened as if main held it');
    const out = await go('T-1#1');
    assert.equal(out.status, 'done', 'no fault and no question to the owner');
  } finally { rig.done(); }
});

test('a push refused again for text that only main holds, after main moved on, is made flat on the newest main again and ends with no fault and no question', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  const refused = 'git exited 1: spillproof pre-push: refused: private-word x26\nerror: failed to push some refs';
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'] }, words: async () => [/zebra-[a-z]+-text/],
    run: async (cmd, args, o) => {
      if (cmd !== 'git') { rig.here.push(cmd); rig.prompts.push(o?.input); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
      if (args.includes('push')) throw Object.assign(new Error(refused), { code: 1, faultCause: 'push-screen-refused' });
      if (args.includes('diff') && args.includes('-U0')) return '';
      return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
    } });
  try {
    const go = run => agent.run({ db: rig.db, run, step: { id: 'make' }, ticket: rig.db.ticket('T-1'), outputs: {} });
    await assert.rejects(go('T-1#1'), e => e.lacks === true);
    await go('T-1#1');
    rig.db.moveRun('T-1#1', ['running'], 'cancelled'); assert.ok(rig.db.startRun({ id: 'T-1#2', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' })); rig.db.kv(`${PLACE}T-1#2`, 'remote');
    assert.match(rig.db.kv('refused-push:T-1:flat'), /^[0-9a-f]{40}$/, 'the first refusal made the branch one commit on top of main, and told the agent nothing');
    assert.equal(rig.db.kv('refused-push:T-1'), null);
    const second = await go('T-1#2').catch(e => e);
    assert.notEqual(second.kind, 'fatal', 'a refusal after the branch was made flat is tried once more');
    rig.db.moveRun('T-1#2', ['running'], 'cancelled'); assert.ok(rig.db.startRun({ id: 'T-1#3', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' })); rig.db.kv(`${PLACE}T-1#3`, 'remote');
    const before = rig.db.kv('refused-push:T-1:flat');
    const other = join(w.root, 'other2'); sh(w.root, 'clone', '-q', w.origin, other);
    writeFileSync(join(other, 'c.txt'), 'c\n'); sh(other, 'add', '.'); sh(other, 'commit', '-q', '-m', 'main moves again'); sh(other, 'push', '-q', 'origin', 'HEAD:main');
    const again = await go('T-1#3').catch(e => e);
    assert.notEqual(again?.kind, 'fatal', String(again?.message));
    assert.notEqual(rig.db.kv('refused-push:T-1:flat'), before, 'the branch was made flat again on the newer main');
  } finally { rig.done(); }
});

test('a push refused for text only main holds, after main moved past the branch, is made flat on top of the newest main and ends with no fault and no question', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  const refused = 'git exited 1: spillproof pre-push: refused: private-word x26\nerror: failed to push some refs';
  let moved = false;
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'] }, words: async () => [/zebra-[a-z]+-text/],
    run: async (cmd, args, o) => {
      if (cmd !== 'git') { rig.here.push(cmd); rig.prompts.push(o?.input); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
      if (args.includes('push')) {
        if (!moved) { // main takes a new commit after the branch was cut, and the checkout fetches it
          moved = true;
          const other = join(w.root, 'other'); sh(w.root, 'clone', '-q', w.origin, other);
          writeFileSync(join(other, 'b.txt'), 'b\n'); sh(other, 'add', '.'); sh(other, 'commit', '-q', '-m', 'main moves'); sh(other, 'push', '-q', 'origin', 'HEAD:main');
          sh(w.root, '-C', args[args.indexOf('-C') + 1], 'fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main');
          throw Object.assign(new Error(refused), { code: 1, faultCause: 'push-screen-refused' });
        }
      }
      if (args.includes('diff') && args.includes('-U0')) return '';
      return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
    } });
  try {
    const go = run => agent.run({ db: rig.db, run, step: { id: 'make' }, ticket: rig.db.ticket('T-1'), outputs: {} });
    const out = await go('T-1#1').catch(e => e);
    assert.equal(out.status, 'done', String(out.message));
    assert.deepEqual(rig.here, [], 'the step ran on the other Mac');
    assert.match(rig.db.kv('refused-push:T-1:flat'), /^[0-9a-f]{40}$/);
    assert.equal(rig.db.kv('refused-push:T-1'), null, 'nothing was told to the agent');
    assert.notEqual(out?.kind, 'fatal', String(out?.message));
    const wt = readdirSync(join(w.root, 'wt')).map(d => join(w.root, 'wt', d));
    assert.ok(wt.some(d => { try { return sh(d, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD') === '' && Number(sh(d, 'rev-list', '--count', 'origin/main..HEAD')) <= 1 && sh(d, 'log', '-1', '--format=%s', 'origin/main').trim() === 'main moves'; } catch { return false; } }), 'the branch holds the newest main and at most one commit above it');
  } finally { rig.done(); }
});

test('a push refused for text only main holds, while the folder holds an untracked picture, is made flat on top of the newest main and ends with no fault and no question', async () => {
  const w = world(), rig = agentRig(w, 'ok');
  const refused = 'git exited 1: spillproof pre-push: refused: private-word x26\nerror: failed to push some refs';
  let moved = false;
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'] }, words: async () => [/zebra-[a-z]+-text/],
    run: async (cmd, args, o) => {
      if (cmd !== 'git') { rig.here.push(cmd); rig.prompts.push(o?.input); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
      if (args.includes('push')) {
        if (!moved) {
          writeFileSync(join(args[args.indexOf('-C') + 1], 'shot.png'), 'x'); // main takes a new commit after the branch was cut, and the checkout fetches it
          moved = true;
          const other = join(w.root, 'other'); sh(w.root, 'clone', '-q', w.origin, other);
          writeFileSync(join(other, 'b.txt'), 'b\n'); sh(other, 'add', '.'); sh(other, 'commit', '-q', '-m', 'main moves'); sh(other, 'push', '-q', 'origin', 'HEAD:main');
          sh(w.root, '-C', args[args.indexOf('-C') + 1], 'fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main');
          throw Object.assign(new Error(refused), { code: 1, faultCause: 'push-screen-refused' });
        }
      }
      if (args.includes('diff') && args.includes('-U0')) return '';
      return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
    } });
  try {
    const go = run => agent.run({ db: rig.db, run, step: { id: 'make' }, ticket: rig.db.ticket('T-1'), outputs: {} });
    const out = await go('T-1#1').catch(e => e);
    assert.equal(out.status, 'done', String(out.message));
    assert.deepEqual(rig.here, [], 'the step ran on the other Mac');
    assert.match(rig.db.kv('refused-push:T-1:flat'), /^[0-9a-f]{40}$/);
    assert.equal(rig.db.kv('refused-push:T-1'), null, 'nothing was told to the agent');
    assert.notEqual(out?.kind, 'fatal', String(out?.message));
    const wt = readdirSync(join(w.root, 'wt')).map(d => join(w.root, 'wt', d));
    assert.ok(wt.some(d => { try { return sh(d, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD') === '' && Number(sh(d, 'rev-list', '--count', 'origin/main..HEAD')) <= 1 && sh(d, 'log', '-1', '--format=%s', 'origin/main').trim() === 'main moves'; } catch { return false; } }), 'the branch holds the newest main and at most one commit above it');
  } finally { rig.done(); }
});

test('a remote run blocked on a missing signed-in browser fails there and runs again at the next place with no question, as its answer names the need', async () => {
  const w = world(), rig = agentRig(w, 'browser');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.blocked, undefined, 'no question to the owner');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), null);
    assert.match(moved(rig.db, 'T-1#1'), /^other: .*sign-in page/);
    assert.equal((await rig.go()).result, 'ran here');
  } finally { rig.done(); }
});

test('a remote run blocked on anything else still asks the owner', async () => {
  const w = world(), rig = agentRig(w, 'other');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.blocked, true, e.message);
    assert.equal(e.question.text, 'Which colour should the badge be?');
  } finally { rig.done(); }
});

test('the words and the need labels of a ticket place nothing', () => {
  const remote = remoteOf({ cmd: ['x'], slots: 1, repos: ['r'] });
  const db = open(':memory:');
  const t = (body, labels = []) => ({ id: 'T-9', repo: 'r', job: 'build', body, labels });
  db.kv(`${CELL}c1`, JSON.stringify({ id: 'c1', state: 'up', url: 'https://c1.example.invalid', startedAt: 1, upAt: 1, idleSince: 1, run: null }));
  for (const body of ['Check the page signed in to the app.', 'Open the page with OF_BROWSER_CDP.', "Read the board's database for the held rows.", 'Build the Mac app and take a screenshot of the Mac app window.', 'Fix the footer text.']) {
    assert.equal(seats(db, { remote, total: 3 })(t(body)), 'burst', body);
    assert.equal(railwayFits(db, t(body), remote), true, body);
  }
  const named = t('Fix the footer text.', ['needs:signed-in-browser']);
  assert.equal(seats(db, { remote, total: 3 })(named), 'burst');
  assert.equal(railwayFits(db, named, remote), true);
});

test('a step here that answers blocked with needs fails here and goes to the other machine, with no question', async () => {
  const w = world(), rig = agentRig(w, 'ok', 'RESULT: {"status":"blocked","needs":["signed-in-browser"],"result":"Sign in to the 1Password app?","class":"accounts","suggestion":"Sign in","evidence":"op says signed out"}\n');
  try {
    rig.db.kvDelete(`${PLACE}T-1#1`);
    const e = await rig.go().catch(x => x);
    assert.equal(e.blocked, undefined, e.message);
    assert.equal(e.lacks, true);
    assert.equal(e.message, 'this machine could not run this step (Sign in to the 1Password app?), so the run goes to the other machine');
    assert.deepEqual(failedAt(rig.db, 'T-1#1').map(f => f.at), ['here']);
    assert.deepEqual(w.said(), [], 'the step send places it again first');
  } finally { rig.done(); }
});

test('a run with no repository: with a home repository it takes a remote cell and its step runs there on the default branch; without one it fails there and runs at the next place', async () => {
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'R-1', source: 'test', job: 'review', title: 'Review the outcome' });
  const total = 2;
  assert.equal(placeRun(db, db.ticket('R-1'), { remote: remoteOf({ cmd: ['x'], slots: 1, repos: ['r'] }), total }), 'local', 'no home: a run with no repository is local');
  const homed = { remote: remoteOf({ cmd: ['x'], slots: 1, repos: ['r'], home: 'r' }), total };
  assert.equal(placeRun(db, db.ticket('R-1'), homed), 'local', 'an outcome review is a side job of this machine');
  db.upsertTicket({ id: 'R-2', source: 'test', job: 'audit', title: 'Read the web' });
  assert.equal(placeRun(db, db.ticket('R-2'), homed), 'remote', 'any other job with no repository goes there');
  // A review that an earlier version placed there ends there.
  const w = world();
  sh(w.repo, 'fetch', '-q', 'origin'); sh(w.repo, 'remote', 'set-head', 'origin', 'main');
  assert.ok(db.startRun({ id: 'R-1#1', ticket: 'R-1', job: 'review', lane: 'x', owner: 'me' }));
  db.kv(`${PLACE}R-1#1`, 'remote');
  const here = [];
  const local = async (cmd, args, o) => { if (cmd !== 'git') { here.push(cmd); return 'RESULT: {"status":"done","result":"ran here"}\n'; } return execFileSync('git', args, { cwd: o?.cwd, encoding: 'utf8' }); };
  const saved = { ...process.env };
  Object.assign(process.env, w.env('ok'));
  try {
    const make = slots => cliAgent({ run: local, git: local, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: slots }, { scratch: join(w.root, 'scratch') });
    const out = await make({ cmd: w.cmd, slots: 1, home: 'r', homeDir: w.repo }).run({ db, run: 'R-1#1', step: { id: 's1' }, ticket: db.ticket('R-1'), outputs: {} });
    assert.equal(out.status, 'done');
    assert.deepEqual(here, [], 'no agent ran on this machine');
    const asked = JSON.parse(w.said()[0].slice(4));
    assert.deepEqual([asked.repo, asked.branch, realpathSync(asked.cwd)], ['origin', 'main', realpathSync(w.repo)]);
    // The same run with no home repository in the settings fails there, and placed again it runs here.
    const bare = () => make({ cmd: w.cmd, slots: 1 }).run({ db, run: 'R-1#1', step: { id: 's1' }, ticket: db.ticket('R-1'), outputs: {} });
    await assert.rejects(bare(), /it has no branch to send\), so the run goes to this machine/);
    assert.equal((await bare()).result, 'ran here');
    assert.equal(w.said().length, 1);
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
});

// Pictures (OSS bug: a build of a screen placed on the other machine lost its screenshots, was sent back once and ended blocked).
test('a remote step whose RESULT names screenshots ends with those pictures kept, and the ticket branch holds none of them', async () => {
  for (const named of ['work', 'pictures']) {
    const w = world(), rig = agentRig(w, 'shots');
    if (named === 'pictures') process.env.FAKE_NAME_SHOTS = '1'; // the agent names its pictures commit as its last
    try {
      const out = await rig.go();
      assert.equal(out.status, 'done', named);
      assert.ok(!w.said().some(l => l.startsWith('refused')), 'the runner took the brief');
      const dir = rig.agent.dir({ run: 'T-1#1' });
      const { lacks, screens } = seenFaults(rig.db, dir, out, false);
      assert.deepEqual(lacks, [], 'the build is not sent back for missing screenshots');
      assert.equal(screens.length, 1);
      assert.deepEqual(Buffer.from(rig.db.blob(screens[0].hash).data), PNG, 'the kept picture is the one made there');
      assert.match(pictured(rig.db, dir, out.findings[0]).image, /^[0-9a-f]{64}$/, 'a finding picture is kept too');
      // Neither the ticket branch nor anything the engine adds in the worktree holds a picture; the pictures commit left the branch.
      assert.equal(sh(w.origin, 'ls-tree', '-r', '--name-only', out.branch).split('\n').filter(f => /\.png$/.test(f)).length, 0);
      assert.equal(readFileSync(join(dir, '.report', 'plan.md'), 'utf8'), '# The plan\n\nTwo steps.\n', 'the report the step wrote is in the run folder, where the question reads it');
      assert.equal(sh(w.origin, 'ls-tree', '-r', '--name-only', out.branch).split('\n').filter(f => f.startsWith('.report/')).length, 0, 'the branch holds no report');
      assert.equal(sh(w.origin, 'log', '-1', '--format=%s', out.branch).trim(), 'ignore the shots');
      assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', out.branch).trim());
      sh(dir, 'add', '-A');
      assert.equal(sh(dir, 'diff', '--cached', '--name-only', 'HEAD').trim(), '', 'git add takes no picture');
      assert.equal(sh(w.origin, 'branch', '--list', 'pictures/*').trim(), '', 'no second branch');
    } finally { delete process.env.FAKE_NAME_SHOTS; rig.done(); }
  }
});

test('a branch that does not come back is a transfer fault: the step waits, asks nothing, and the next try brings the pictures without a new job', async () => {
  const w = world(), rig = agentRig(w, 'shots');
  try {
    rig.cut.downFrom = 1; // the first fetch is the one after the step
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.transfer, true);
    assert.equal(e.blocked, undefined, 'no question for the owner');
    assert.equal(e.question, undefined);
    rig.cut.downFrom = Infinity;
    const out = await rig.go();
    assert.equal(out.status, 'done');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'the job ran once: its answer was kept');
    assert.deepEqual(seenFaults(rig.db, rig.agent.dir({ run: 'T-1#1' }), out, false).lacks, []);
    assert.equal(sh(w.origin, 'ls-tree', '-r', '--name-only', out.branch).split('\n').filter(f => /\.png$/.test(f)).length, 0, 'the pictures commit left the branch');
  } finally { rig.done(); }
});

test('a turn of the write limiter while the work comes back keeps its own words and time, so it holds no other run', async () => {
  const w = world(), rig = agentRig(w, 'shots');
  try {
    rig.cut.downFrom = 1;
    rig.cut.error = Object.assign(new Error(`${WRITE_PACE_WORDS}: the next try is at 19:43 UTC.`), { retryAt: 7 });
    const e = await rig.go().catch(x => x);
    assert.ok(isPrPace(e), e.message);
    assert.equal(e.retryAt, 7, 'the time the limiter gave');
    rig.cut.downFrom = Infinity;
    assert.equal((await rig.go()).status, 'done');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'the job ran once: its answer was kept');
  } finally { rig.done(); }
});

// The runner refuses a brief that names a push to any branch but the ticket's (0.69.4 named a second pictures branch: every job refused).
test('the full brief of a repository step passes the job runner\'s own check, and a run with no repository is told to push nothing', () => {
  const branch = 'of/b-cd4a8a25abc2', note = remoteNote(branch);
  for (const text of [note, remoteNote(branch, 60, needsNote(null, 'cells')), `${note}${commitNote(branch)}`]) assert.equal(otherBranchPush(text, branch), null);
  assert.ok([...note.matchAll(/git push origin HEAD:(\S+?)`/g)].length >= 2, 'the work and the pictures both go to the ticket branch');
  assert.equal(otherBranchPush(homeNote(), 'main'), null);
  assert.doesNotMatch(homeNote(), /git push/);
  assert.match(homeNote(), /needs a screenshot/);
  // The check itself catches what 0.69.4 sent.
  assert.match(otherBranchPush(`push them with \`git push -q -f origin "$(git commit-tree x)":refs/heads/pictures/${branch}\``, branch), /but this job may push only to/);
  assert.match(otherBranchPush(note, 'of/other'), /push to branch of\/b-cd4a8a25abc2, but this job may push only to of\/other/, 'the pushes of the note are read');
});

test('a brief the job runner refuses: the run goes to the next place at once, the same remote try is not made again, and the ticket is not held', async () => {
  const w = world(), rig = agentRig(w, 'ok', undefined, 'Publish the page: run `git push origin HEAD:gh-pages`.');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.remote, true);
    assert.equal(e.retryAt, rig.now(), 'no wait');
    assert.notEqual(moved(rig.db, 'T-1#1'), null);
    assert.equal(rig.db.kv(DOWN), null, 'the other machine is fine: other runs still go there');
    assert.match(moved(rig.db, 'T-1#1'), /^other: its job was refused: .*may push only to/);
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.deepEqual(rig.here, ['claude']);
    assert.equal(w.said().filter(l => /^(run|refused) /.test(l)).length, 1, 'one try there');
    assert.equal(placeRun(rig.db, rig.db.ticket('T-1'), { remote: remoteOf({ cmd: ['x'], slots: 1, repos: ['r'] }), total: 3 }), 'remote', 'its next run may go there');
  } finally { rig.done(); }
});

test('an old need row of a ticket places nothing: its open ticket goes to the other machine', () => {
  const db = open(':memory:');
  try {
    const remote = remoteOf({ cmd: ['x'], slots: 1, repos: ['r'] });
    db.upsertTicket({ id: 'T-open', source: 'test', job: 'build', repo: 'r', title: 'T-open', intent: 'open' });
    db.kv('need:T-open', JSON.stringify({ needs: ['signed-in-browser'], why: 'it needs the sign-in' })); // as an older engine stored it
    assert.equal(placeRun(db, db.ticket('T-open'), { remote, total: 3 }), 'remote');
  } finally { db.close(); }
});

test('a job that fails there is a fault that waits, and the place is kept', async () => {
  const w = world(), rig = agentRig(w, 'fail');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient');
    assert.equal(e.remote, true, 'the fault of that job, not of this machine');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote');
    assert.equal(rig.db.kv(DOWN), null, 'one failed job holds no placement');
  } finally { rig.done(); }
});

test('jobs that fail there in a row with the same words: new runs stop going there and wait, as a machine that is down is no failure of a run, and a job that works ends the row', async () => {
  const w = world(), rig = agentRig(w, 'fail');
  const other = { id: 'T-2', repo: 'r' }, at = { remote: remoteOf({ cmd: w.cmd, slots: 2, repos: ['r'] }), total: 4 };
  try {
    for (let i = 1; i < FAILS_IN_ROW; i++) await rig.go().catch(x => x);
    assert.equal(rig.db.kv(DOWN), null);
    assert.equal(placeRun(rig.db, other, at), 'remote', 'under the count a new run still goes there');
    // A job that works ends the row: the count starts again.
    process.env.FAKE_MODE = 'ok';
    assert.equal((await rig.go()).status, 'done');
    process.env.FAKE_MODE = 'fail';
    for (let i = 1; i < FAILS_IN_ROW; i++) await rig.go().catch(x => x);
    assert.equal(rig.db.kv(DOWN), null, 'the earlier failures no longer count');
    const e = await rig.go().catch(x => x);
    assert.equal(e.remote, true);
    assert.equal(Number(rig.db.kv(DOWN)), rig.now() + 300_000);
    assert.equal(placeRun(rig.db, other, at), null, 'a new run waits: it does not start here');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote', 'the failed run keeps its place for its next try');
  } finally { rig.done(); }
});

test('failures there with different words, or of a refused push, are no row: placements go on', () => {
  const db = open(':memory:', { now: () => 1e12 });
  const fault = (words, more = {}) => Object.assign(new Error(`the job on the other machine failed (exit 1): ${words}`), { kind: 'transient', remote: true, ...more });
  for (const words of ['the model call failed', 'no room on the disk', 'the model call failed']) farFailed(db, 'T-1#1', fault(words), 300, 'of/b-cd4a8a25abc2');
  assert.equal(db.kv(DOWN), null, 'different words in between');
  for (let i = 0; i < FAILS_IN_ROW + 1; i++) farFailed(db, 'T-1#1', fault('failed to push some refs', { pushRefused: true }), 300, 'of/b-cd4a8a25abc2');
  assert.equal(db.kv(DOWN), null, 'a refused push is its branch\'s fault');
  // The same words from jobs of different tickets are equal: the branch and the numbers in them are not compared.
  farFailed(db, 'T-1#1', fault('the model call failed'), 300, 'of/b-cd4a8a25abc2');
  for (let i = 2; i <= FAILS_IN_ROW; i++) farFailed(db, `T-${i}#1`, fault(`job ${i}00${i} on of/T-${i}: the model call failed`), 300, `of/T-${i}`);
  assert.equal(db.kv(DOWN), null, 'the first of these had other words');
  farFailed(db, 'T-9#1', fault('job 9009 on of/b-f5d132d4bb1d: the model call failed'), 300, 'of/b-f5d132d4bb1d');
  assert.equal(Number(db.kv(DOWN)), 1e12 + 300_000);
  assert.match(cellView(db, { remote: remoteOf({ cmd: ['job'], slots: 1, repos: ['r'] }), total: 2 }).remoteDownReason, /^the job on the other machine failed .*the model call failed \(3 jobs in a row failed there with the same words\)$/);
  assert.equal(JSON.parse(db.kv(OUT)).since, 1e12, 'the hold starts the count of time out');
});

// A copy engine whose job runner pointed at a closed address (2026-12-22): every job ended with no answer (exit 5), and the card
// read "8 jobs in a row failed there with the same words: the job on the other machine failed (exit 5): [runner] settled: no answ",
// the engine's own words in all of its 120 characters, and the alarm said "for 1 minutes".
test('a row of failures there: the card and the alarm begin with what the job runner said', () => {
  let now = 1e12;
  const db = open(':memory:', { now: () => now });
  const said = '[runner] settled: no answer from the job service after the request left (TypeError); the job may be running there';
  const fault = () => Object.assign(new Error(`the job on the other machine failed (exit 5): ${said}`), { kind: 'transient', remote: true, settled: true, code: 5, reason: said });
  for (let i = 1; i <= FAILS_IN_ROW; i++) farFailed(db, `T-${i}#1`, fault(), 60, `of/T-${i}`);
  const card = cellView(db, { remote: remoteOf({ cmd: ['job'], slots: 1, repos: ['r'] }), total: 2 }).remoteDownReason;
  assert.match(card.slice(0, 120), /^settled: no answer from the job service after the request left \(TypeError\)/);
  assert.match(card, /3 jobs in a row failed there with the same words/);
  now += 61_000;
  farFailed(db, 'T-9#1', fault(), 60, 'of/b-f5d132d4bb1d');
  const alarms = db.alarms().filter(a => a.key === 'engine:remote-down');
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /has taken no job for 1 minute: settled: no answer from the job service/);
});

test('a branch that moved while the job ran: the job merges it in, and the commit already there stays', async () => {
  const w = world(), rig = agentRig(w, 'moved');
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done', out.result);
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.ok(existsSync(join(dir, 'made-there.txt')), 'the job\'s commit is in the run worktree');
    assert.ok(existsSync(join(dir, 'moved.txt')), 'the commit that moved the branch is kept');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', `refs/heads/${out.branch}`).trim());
    assert.deepEqual(sh(dir, 'log', '--format=%s', '-1', '--first-parent', 'HEAD^1').trim(), 'work from the other machine');
    assert.equal(sh(dir, 'log', '--format=%s', '-1', 'HEAD^2').trim(), 'a push while the job ran', 'the moved branch is merged in, with no commit written again');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote');
  } finally { rig.done(); }
});

test('a push the remote refused because the branch moved is a fault of that ticket alone, and it names the branch and both commits', async () => {
  const w = world(), rig = agentRig(w, 'refused');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.remote, true, 'no outage of either machine');
    assert.equal(e.pushRefused, true);
    const tip = sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim();
    assert.match(e.message, new RegExp(`branch of/b-cd4a8a25abc2 was refused: the branch moved to ${tip.slice(0, 12)}`));
    assert.match(e.message, /its commit [0-9a-f]{12} is not on it/);
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote', 'the run keeps its place');
  } finally { rig.done(); }
});

test('a push refused with git\'s behind-tip wording carries the cause push-tip-behind', async () => {
  const rig = agentRig(world(), 'behind');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.faultCause, 'push-tip-behind', e.message);
    assert.equal(diagnose(rig.db, { ticket: 'T-1', run: 'T-1#1', sid: 'build/make', error: e.message, kind: e.kind, cause: e.faultCause }).kind, 'push-tip-behind');
  } finally { rig.done(); }
});

test('a push refused because the branch moved carries the cause branch-parted, and a rewrite does not', async () => {
  for (const [mode, cause] of [['refused', 'branch-parted'], ['rewrote', undefined]]) {
    const rig = agentRig(world(), mode);
    try {
      const e = await rig.go().catch(x => x);
      assert.equal(e.faultCause, cause, mode);
      if (cause) assert.equal(diagnose(rig.db, { ticket: 'T-1', run: 'T-1#1', sid: 'build/make', error: e.message, kind: e.kind, cause: e.faultCause }).kind, cause);
    } finally { rig.done(); }
  }
});

test('a refused push to a branch that did not move says the job rewrote the branch, and the next try runs at the next place', async () => {
  const w = world(), rig = agentRig(w, 'rewrote');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.remote, true, 'no outage of either machine');
    assert.equal(e.pushRefused, true);
    const tip = sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim();
    assert.equal(tip, sh(w.origin, 'rev-parse', 'refs/heads/main').trim(), 'the branch on the remote did not move');
    assert.match(e.message, new RegExp(`branch of/b-cd4a8a25abc2 was refused: the job rewrote the branch\\. The branch still holds ${tip.slice(0, 12)}, the commit the job started from`));
    assert.match(e.message, /The next try runs at the next place/);
    assert.doesNotMatch(e.message, /the branch moved/);
    assert.equal(e.retryAt, rig.now(), 'the next try waits for nothing');
    assert.match(moved(rig.db, 'T-1#1'), /^other: /, 'the run failed on the other machine');
    const [{ head }] = failedAt(rig.db, 'T-1#1');
    assert.equal(head, tip, 'the refusal holds the head of the branch');
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.equal(failedAt(rig.db, 'T-1#1').length, 1, 'no offer back at the same head');
    assert.deepEqual(rig.here, ['claude'], 'the next try ran on this machine');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'the same job did not run there again');
  } finally { rig.done(); }
});

for (const [mode, n] of [['prepush', 3], ['prepush13', 13]]) test(`a push the repository's push check refused (${n} faults) keeps no ticket on this machine, names the push check and tells the next try the faults`, async () => {
  const w = world(), rig = agentRig(w, mode);
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.pushRefused, true);
    assert.match(e.message, /the push check of the repository refused the push/);
    assert.match(e.message, new RegExp(`prepush: ${n} fault\\(s\\)`));
    assert.doesNotMatch(e.message, /rewrote/);
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote', 'the run keeps its place: it may run on any machine');
    assert.match(rig.db.kv('pushfaults:T-1'), new RegExp(`^prepush: ${n} fault\\(s\\)`));
    const out = await rig.go();
    assert.equal(out.result, 'fixed', 'the next try, sent there again, was told the faults');
    assert.equal(rig.db.kv('pushfaults:T-1'), null, 'the faults are dropped once a push passed');
    assert.deepEqual(rig.here, []);
  } finally { rig.done(); }
});

test('a job the command settled (exit 5, do not re-run): the same request is never sent again, and after two tries with no answer the step runs at the next place', async () => {
  // Live, 2026-12-22, with the Poolshark command: a job it could not read back was settled, and each try after it got the same
  // refusal at once, five times, with the ticket waiting between them.
  const w = world(), rig = agentRig(w, 'settled');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.settled, true, e.message);
    assert.equal(e.kind, 'transient');
    assert.equal(e.remote, true, 'no outage of either machine');
    assert.match(e.message, /^the other machine gave no answer, so the next try asks if its job is still there: \[poolshark\] settled: an identical request settled.*do not re-run$/);
    assert.equal(e.retryAt, rig.now(), 'the next try waits for nothing');
    const e2 = await rig.go().catch(x => x);
    assert.match(e2.message, /^the other machine gave no answer 2 times, so the next try runs at the next place: .*do not re-run/);
    assert.match(moved(rig.db, 'T-1#1'), /^other: /, 'the run failed on the other machine');
    assert.equal(rig.db.kv(FAILS), null, 'a replayed answer is no failure of that machine');
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.deepEqual(rig.here, ['claude'], 'the next try ran on this machine');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 2, 'the second try is a new request, the third is not sent');
  } finally { rig.done(); }
});

test('a job stopped at its limit there keeps its commits, and the next try runs at the next place at once with no second job there', async () => {
  const w = world(), rig = agentRig(w, 'limit');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.limitHit, true, e.message);
    assert.equal(e.kind, 'transient');
    assert.equal(e.remote, true, 'no outage of either machine');
    assert.match(e.message, /^the job on the other machine was stopped at its limit of 10 minutes\. 1 commit of it is on the branch of\/b-cd4a8a25abc2 and in this worktree; edits it had not committed are lost with its checkout there\. The next try runs at the next place/);
    assert.equal(e.retryAt, rig.now(), 'the next try waits for nothing');
    assert.match(moved(rig.db, 'T-1#1'), /^other: its job there was stopped at the 10-minute limit of the step/, 'the run failed on the other machine');
    assert.equal(rig.db.kv(FAILS), null, 'a job stopped at its limit is no failure of that machine');
    // The commit the stopped job made is on the ticket's branch and in the run's worktree; its edit with no commit is not.
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.equal(sh(w.origin, 'log', '-1', '--format=%s', 'refs/heads/of/b-cd4a8a25abc2').trim(), 'work from the other machine');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
    assert.ok(existsSync(join(dir, 'made-there.txt')) && !existsSync(join(dir, 'half-done.txt')));
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.deepEqual(rig.here, ['claude'], 'the next try ran on this machine');
    assert.match(rig.prompts[0], /The other machine could not run this ticket's step, so it runs at the next place: its job there was stopped at the 10-minute limit of the step/);
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'no second job there');
  } finally { rig.done(); }
});

test('a job stopped at its limit there keeps its edits that no commit held: the next try here goes on from them, and the branch does not hold them', async () => {
  const w = world(), rig = agentRig(w, 'saved');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.limitHit, true, e.message);
    assert.match(e.message, /^the job on the other machine was stopped at its limit of 10 minutes\. 1 commit of it is on the branch of\/b-cd4a8a25abc2 and in this worktree; the edits it had not committed 4 minutes before the stop are in this worktree, with no commit\. The next try runs at the next place/);
    assert.match(moved(rig.db, 'T-1#1'), /this worktree holds the commits it made and, with no commit, the edits it had not committed$/);
    // The saver's commit left the branch again: the branch and the worktree hold the job's own commit, and the edit is in the
    // worktree with no commit. An edit made after the saver ran is gone.
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.equal(sh(w.origin, 'log', '-1', '--format=%s', 'refs/heads/of/b-cd4a8a25abc2').trim(), 'work from the other machine');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
    assert.equal(sh(dir, 'status', '--porcelain').trim(), '?? half-done.txt');
    assert.equal(readFileSync(join(dir, 'half-done.txt'), 'utf8'), 'no commit holds this\n');
    assert.ok(!existsSync(join(dir, 'too-late.txt')));
    // The saver's commit (the commit the worktree stood on before it was taken off) is the board's own, whatever identity the
    // checkout there has, and holds the edit alone: never the run's notes or reports.
    assert.equal(sh(dir, 'log', '-1', '--format=%s|%an|%ae|%cn|%ce', 'ORIG_HEAD').trim(), `${UNFINISHED_MARK}|Outcome Factory|noreply@outcome-factory.invalid|Outcome Factory|noreply@outcome-factory.invalid`);
    assert.equal(sh(dir, 'show', '--name-only', '--format=', 'ORIG_HEAD').trim(), 'half-done.txt');
    assert.ok(!existsSync(join(dir, '.proof', 'note.md')) && !existsSync(join(dir, '.report', 'note.md')));
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.deepEqual(rig.here, ['claude'], 'the next try ran on this machine');
    assert.ok(existsSync(join(dir, 'half-done.txt')), 'with the edit still there');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'no second job there');
  } finally { rig.done(); }
});

test('the job there is told its limit, the same minutes the command gets, and a step past the longest job is still placed there first: the step send finds it out', () => {
  assert.equal(jobMinutes(60 * 60_000, 120), 60, 'a 60-minute step: a 60-minute job');
  assert.equal(jobMinutes(9 * 3_600_000, 120), 120, 'never longer than the longest job the other machine takes');
  assert.equal(jobMinutes(0, 120), 120, 'a step with no limit of its own gets the longest job');
  const note = remoteNote('of/b-cd4a8a25abc2', 60);
  assert.match(note, /This job is stopped 60 minutes after it starts, and its checkout is removed then\. Before any other work, start this command/);
  assert.ok(note.includes(`\`${SAVE_EDITS('of/b-cd4a8a25abc2', 60)}\``) && SAVE_EDITS('of/b-cd4a8a25abc2', 60).includes(`+ ${56 * 60} - $(date +%s) )); [ $s -gt ${56 * 60} ] && s=${56 * 60}; [ $s -lt -240 ] && s=${56 * 60}; [ $s -lt 0 ] && s=0; sleep $s; git add -A -- . ":!.proof" ":!.report"; GIT_AUTHOR_NAME="Outcome Factory" GIT_AUTHOR_EMAIL=noreply@outcome-factory.invalid GIT_COMMITTER_NAME="Outcome Factory" GIT_COMMITTER_EMAIL=noreply@outcome-factory.invalid git commit -q --no-verify -m "${UNFINISHED_MARK}"; git push -q origin HEAD:of/b-cd4a8a25abc2 ;`), 'the saver runs 4 minutes before the stop, commits as the board, and leaves out the notes of the run');
  assert.match(SAVE_EDITS('of/b-cd4a8a25abc2', 2), /\+ 60 - \$\(date \+%s\) \)\); \[ \$s -gt 60 \]/, 'a short job: at its half');
  assert.match(note, /When that commit is already there as you finish, leave it: commit and push on top of it as before/);
  assert.match(note, /Still commit and push after each part of the work/);
  assert.equal(otherBranchPush(note, 'of/b-cd4a8a25abc2'), null, 'a job runner takes the brief: it names no push to another branch');
  assert.doesNotMatch(remoteNote('of/b-cd4a8a25abc2'), /This job is stopped/);
  const db = open(':memory:'), remote = remoteOf({ cmd: ['x'], slots: 2, repos: ['r'], timeoutMin: 120 });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 't' });
  const book = { steps: [{ id: 'make', kind: 'agent', timeout: 121 * 60 }] }, limitMs = s => s.timeout * 1000;
  assert.equal(placeRun(db, db.ticket('T-1'), { remote, total: 3, longestMs: longestAgentMs(book, limitMs) }), 'remote', 'a 121-minute step: placed by the rule, not by its length');
  assert.equal(placeRun(db, db.ticket('T-1'), { remote, total: 3, longestMs: longestAgentMs({ steps: [{ id: 'make', kind: 'agent', timeout: 120 * 60 }] }, limitMs) }), 'remote', 'a 120-minute step: the other machine');
});

test('the saver counts its wait from the start of the job, so an agent that starts it late still saves at the same minute', () => {
  // The wait the saver would sleep, in a checkout made `age` seconds ago: a clone (.git/description) and a worktree (.git, a file).
  const waitIn = (dir, age, minutes = 60) => {
    const made = Date.now() / 1000 - age;
    utimesSync(statSync(join(dir, '.git')).isDirectory() ? join(dir, '.git', 'description') : join(dir, '.git'), made, made);
    return Number(execFileSync('sh', ['-c', /nohup sh -c '([^']*)'/.exec(SAVE_EDITS('of/b-cd4a8a25abc2', minutes))[1].split('; git add')[0].replace('sleep $s', 'echo $s')], { cwd: dir, encoding: 'utf8' }).trim());
  };
  const near = (got, want) => Math.abs(got - want) <= 5;
  const root = tmp(), clone = join(root, 'clone'), tree = join(root, 'tree');
  sh(root, 'init', '-q', clone); sh(clone, 'commit', '-q', '--allow-empty', '-m', 'first'); sh(clone, 'worktree', 'add', '-q', '--detach', tree);
  for (const dir of [clone, tree]) {
    assert.ok(near(waitIn(dir, 0), 56 * 60), 'started with the job: 56 minutes');
    assert.ok(near(waitIn(dir, 30 * 60), 26 * 60), 'started 30 minutes late: 26 minutes, the same minute of the job');
    assert.equal(waitIn(dir, 58 * 60), 0, 'started after that minute: it saves at once');
    assert.equal(waitIn(dir, 3 * 3600), 56 * 60, 'a checkout older than the limit is not this job\'s: it counts from its own start');
    assert.equal(waitIn(dir, -3600), 56 * 60, 'a time that cannot be: never longer than from its own start');
  }
});

test('a job that finishes after its saver ran: the saver\'s commit leaves the branch, and the job\'s own commit holds its edits', async () => {
  const w = world(), rig = agentRig(w, 'late');
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done');
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.deepEqual(sh(w.origin, 'log', '--format=%s|%an', 'refs/heads/main..refs/heads/of/b-cd4a8a25abc2').trim().split('\n'), ['finished after the saver|t', 'work from the other machine|t'], 'no commit of the saver is on the branch');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
    assert.equal(sh(dir, 'status', '--porcelain').trim(), '', 'nothing is left with no commit');
    assert.deepEqual(sh(dir, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), ['half-done.txt', 'too-late.txt'], 'the job\'s commit holds the edits the saver took and its own');
    assert.deepEqual(rig.here, [], 'no agent ran on this machine: the commit the agent named is read as the one that stands for it');
    assert.deepEqual(sh(dir, 'for-each-ref', 'refs/replace').trim(), '', 'no graft is left behind');
  } finally { rig.done(); }
});

test('a job that finishes with only its saver\'s commit: the commit leaves the branch and its edits stay in the worktree with no commit', async () => {
  const w = world(), rig = agentRig(w, 'lateTop');
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done');
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.equal(sh(w.origin, 'log', '-1', '--format=%s', 'refs/heads/of/b-cd4a8a25abc2').trim(), 'work from the other machine');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
    assert.equal(sh(dir, 'status', '--porcelain').trim(), '?? half-done.txt');
  } finally { rig.done(); }
});

test('the saver\'s commit stays where the remote moved meanwhile, and a branch with none is left as it is', async () => {
  const root = tmp(), origin = join(root, 'o.git'), a = join(root, 'a'), b = join(root, 'b');
  const git = async args => sh(root, ...args);
  sh(root, 'init', '-q', '--bare', origin); sh(root, 'clone', '-q', origin, a);
  const add = (dir, name, m) => { writeFileSync(join(dir, name), name); sh(dir, 'add', '.'); sh(dir, 'commit', '-q', '-m', m); return sh(dir, 'rev-parse', 'HEAD').trim(); };
  const from = add(a, 'one', 'first'); add(a, 'two', 'second'); sh(a, 'push', '-q', 'origin', 'HEAD:refs/heads/w');
  assert.equal(await dropUnfinished(git, a, from, { branch: 'w' }), null, 'no saver\'s commit: nothing changes');
  add(a, 'three', UNFINISHED_MARK); const tip = add(a, 'four', 'fourth'); sh(a, 'push', '-q', 'origin', 'HEAD:refs/heads/w');
  sh(root, 'clone', '-q', '--branch', 'w', origin, b); add(b, 'five', 'another push'); sh(b, 'push', '-q', 'origin', 'HEAD:refs/heads/w');
  assert.equal(await dropUnfinished(git, a, from, { branch: 'w' }), null, 'the remote moved: nothing is replaced');
  assert.equal(sh(a, 'rev-parse', 'HEAD').trim(), tip, 'and the worktree keeps its commits');
});

test('commits that conflict with the moved branch send the run back to its build here with the conflict named, not to the same job', async () => {
  const w = world(), rig = agentRig(w, 'clash');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'fatal', e.message);
    assert.equal(e.remote, undefined);
    assert.match(e.sendBack, /branch of\/b-cd4a8a25abc2 moved while it ran/);
    assert.match(e.sendBack, /The conflict: made-there\.txt, branch of\/b-cd4a8a25abc2, mine [0-9a-f]{40}, the branch [0-9a-f]{40}/);
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), null, 'the build runs here next');
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim(), 'the worktree holds the moved branch');
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.deepEqual(rig.here, ['claude'], 'the build ran on this machine');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'the same job did not run there again');
  } finally { rig.done(); }
});

test('a run on a Railway cell: a refused job, a stop at the limit and a named need fail it there, and the next place is the other machine', async () => {
  for (const mode of ['rejected', 'limit', 'needs']) {
    const w = world(), rig = agentRig(w, mode, undefined, undefined, { railwayOnly: ['r'] }); // railwayOnly loads and places nothing
    try {
      rig.db.kv(`${CELL}cell-1`, JSON.stringify({ id: 'cell-1', state: 'up', url: 'https://cell-1.example.invalid', startedAt: 1, upAt: 1, idleSince: null, run: 'T-1#1' }));
      rig.db.kv(`${PLACE}T-1#1`, 'burst:cell-1');
      const e = await rig.go().catch(x => x);
      assert.equal(e.kind, 'transient', `${mode}: ${e.message}`);
      // A refusal from the cell's own list of repositories is an old cell build: the cell is held, the run failed nowhere.
      if (mode === 'rejected') assert.equal(moved(rig.db, 'T-1#1'), null, mode);
      else { assert.match(moved(rig.db, 'T-1#1'), /^cells: /, mode); assert.equal(e.retryAt, rig.now(), `${mode}: the move charges no try`); }
      assert.deepEqual(rig.here, [], mode);
      assert.equal(placeRun(rig.db, rig.db.ticket('T-1'), { remote: rig.agent.remoteSlots, total: 3, run: 'T-1#1' }), mode === 'needs' ? 'local' : 'remote', mode); // a need only this Mac has (engine) keeps the run here
    } finally { rig.done(); }
  }
  // A step too long for a cell fails there with the reason and goes to the next place.
  const w = world(), rig = agentRig(w, 'ok', undefined, undefined, { timeoutMin: 5 });
  try {
    rig.db.kv(`${PLACE}T-1#1`, 'burst:cell-1');
    await assert.rejects(rig.go(), /^Error: a Railway cell could not run this step \(its limit is over 5 minutes\), so the run goes to the other machine$/);
    assert.deepEqual(rig.here, []);
  } finally { rig.done(); }
});

test('a need label gives a ticket no here-only words: its card names the other machine', () => {
  const remote = remoteOf({ cmd: ['x'], slots: 2, repos: ['r'] });
  const db = open(':memory:');
  for (const [id, body] of [['A', 'Fix the footer.'], ['B', 'Check the page.']]) db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', blockers: [], repo: 'r', body, labels: id === 'B' ? ['needs:signed-in-browser'] : [] });
  const L = layoutOf([{ id: 'main', catchAll: true, slots: 1 }], 2, []);
  const why = explainer(db, L, { seat: () => seats(db, { remote, total: 2 }), remote });
  const text = why(db.ticket('B'));
  assert.doesNotMatch(text, /only this machine/);
  assert.doesNotMatch(text, /a free slot may host it/);
});

test('the repositories a job service lists are read from its own command, and no list is null', async () => {
  const fake = (code, text) => () => ({ stdout: { on: (e, f) => { if (e === 'data') setImmediate(() => f(text)); } }, on: (e, f) => { if (e === 'close') setTimeout(() => f(code), 5); }, kill() {} });
  assert.deepEqual(await jobRepos({ cmd: ['x'], spawner: fake(0, 'alpha\nweb-app, beta\n') }), ['alpha', 'web-app', 'beta']);
  assert.equal(await jobRepos({ cmd: ['x'], spawner: fake(2, 'alpha') }), null);
  assert.equal(await jobRepos({ cmd: ['x'], spawner: fake(0, '') }), null);
});

test('the notes for the other machine do not tell the agent to manage its temp folder', () => {
  for (const note of [remoteNote('of/b-cd4a8a25abc2'), homeNote()]) {
    assert.doesNotMatch(note, /TMPDIR|mktemp|rm -rf/, 'the job service owns the folder');
  }
});

// OSS-4727: the tries. Each send of one agent step to one machine is one row, with the machine, the sheet, the needs and how it ended.
const sheetsFor = (db, machines) => { for (const m of machines) db.sheetPut({ machine: m, hash: `h-${m.replace(/\W/g, '')}`, body: JSON.stringify({ os: 'linux', repos: ['r', 'none'], minutes: 90, browser: false, board: false, rewrite: false, vault: false, build: 'r1' }), sent: true }); };

test('a try names the machine, the sheet, the needs, its start and its end on each of the three machine kinds, and the run holds the machine of its last try', async () => {
  const kinds = [['engine Mac', null], ['other Mac', 'remote'], ['cell:cell-1', 'burst:cell-1']];
  for (const [machine, place] of kinds) {
    const w = world(), rig = agentRig(w, 'ok');
    try {
      sheetsFor(rig.db, ['engine Mac', 'other Mac', 'cell:cell-1']);
      rig.db.kv(`${CELL}cell-1`, JSON.stringify({ id: 'cell-1', state: 'up', url: 'https://cell-1.example.invalid', startedAt: 1, upAt: 1, idleSince: null, run: 'T-1#1' }));
      if (place) rig.db.kv(`${PLACE}T-1#1`, place); else rig.db.kvDelete(`${PLACE}T-1#1`);
      rig.wait(5);
      const out = await rig.go();
      assert.equal(out.status, 'done', machine);
      const [t, ...rest] = rig.db.triesOf('T-1#1');
      assert.equal(rest.length, 0, `${machine}: one send is one try`);
      assert.deepEqual([t.machine, t.step, t.n, t.ticket, t.ended, t.reach], [machine, 's1', 1, 'T-1', 'done', null]);
      assert.equal(t.sheet, `h-${machine.replace(/\W/g, '')}`, `${machine}: the sheet hash the engine kept for it`);
      assert.deepEqual(t.needs, [], 'the needs of the step, as needsOf names them: none for a plain ticket');
      assert.ok(t.start > 0 && t.end >= t.start, `${machine}: start and end`);
      assert.match(t.inputs, /^[0-9a-f]{16}$/);
      assert.equal(rig.db.run('T-1#1').machine, machine);
      assert.equal(rig.db.kv(`${PLACE}T-1#1`), place, `${machine}: the slot is the same as before`);
    } finally { rig.done(); }
  }
});

test('no try ends lacked: a blocked needs-engine answer, a cancel, a restart and an account limit each end with no lack', async () => {
  const ends = {};
  const w = world(), needs = agentRig(w, 'needs');
  try { await needs.go().catch(() => null); ends.needs = needs.db.triesOf('T-1#1').at(-1); } finally { needs.done(); }
  const w2 = world(), cancelled = agentRig(w2, 'hang');
  try {
    const stop = new AbortController();
    const going = cancelled.agent.run({ db: cancelled.db, run: 'T-1#1', step: { id: 's1' }, ticket: cancelled.db.ticket('T-1'), outputs: {}, signal: stop.signal }).catch(e => e);
    assert.ok(await until(() => w2.said().some(l => l.startsWith('run '))));
    assert.equal(cancelled.db.triesOf('T-1#1').at(-1).ended, null, 'open while the call runs');
    // An engine restart closes the open try.
    assert.equal(cancelled.db.triesRestart(), 1);
    ends.restart = cancelled.db.triesOf('T-1#1').at(-1);
    stop.abort(); await (await going)?.stopping; // the cancel command has ended before the test ends: no child or pipe is left open
    assert.equal(cancelled.db.triesOf('T-1#1').at(-1).ended, 'restart', 'the first end stands');
  } finally { cancelled.done(); }
  const w3 = world(), stopped = agentRig(w3, 'hang');
  try {
    const stop = new AbortController();
    const going = stopped.agent.run({ db: stopped.db, run: 'T-1#1', step: { id: 's1' }, ticket: stopped.db.ticket('T-1'), outputs: {}, signal: stop.signal }).catch(e => e);
    assert.ok(await until(() => w3.said().some(l => l.startsWith('run '))));
    stop.abort(); await (await going)?.stopping; // as above
    ends.cancel = stopped.db.triesOf('T-1#1').at(-1);
  } finally { stopped.done(); }
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-2', source: 'test', job: 'build', title: 'x' });
  assert.ok(db.startRun({ id: 'T-2#1', ticket: 'T-2', job: 'build', lane: 'x', owner: 'me' }));
  const limit = cliAgent({ run: async () => { throw Object.assign(new Error('Claude usage limit reached'), { kind: 'transient' }); }, output: 'text' });
  await limit.run({ db, run: 'T-2#1', step: { id: 's1' }, ticket: db.ticket('T-2'), outputs: {} }).catch(() => null);
  ends.limit = db.triesOf('T-2#1').at(-1);
  assert.deepEqual([ends.needs.ended, ends.needs.reach, ends.needs.machine], ['failed', null, 'other Mac']);
  assert.deepEqual([ends.cancel.ended, ends.restart.ended, ends.limit.ended], ['cancelled', 'restart', 'failed']);
  for (const k of ['cancel', 'restart', 'limit']) assert.equal(ends[k].reach, null, k);
});

test('a try cannot be written with a slot kind for a machine, a reach with no lack, or a lack with no reach', () => {
  const db = open(':memory:');
  const base = { run: 'R#1', step: 's', ticket: 'T', needs: { repo: 'r' } };
  assert.throws(() => db.tryOpen({ ...base, machine: 'railway' }), /constraint/i);
  assert.throws(() => db.tryOpen({ ...base, machine: 'cell:' }), /constraint/i);
  const id = db.tryOpen({ ...base, machine: 'engine Mac' });
  assert.throws(() => db.tryEnd(id, 'asleep'), /constraint/i);
  assert.throws(() => db.tryEnd(id, 'lacked', 'why', null), /constraint/i);
  assert.equal(db.tryEnd(id, 'done', 'x', 'run'), true, 'a reach given to a done end is dropped');
  assert.equal(db.triesOf('R#1')[0].reach, null);
});

test('the place and goes rows of live runs move into the run row, the rows of ended runs go, and a start that stops halfway copies again to the same result', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const file = join(tmp(), 'board.db');
  const first = open(file);
  for (const id of ['A', 'B', 'C', 'D']) { first.upsertTicket({ id, source: 'test', job: 'build', title: id }); assert.ok(first.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', owner: 'me' })); }
  first.moveRun('D#1', ['running'], 'cancelled');
  first.close();
  // The rows of the old shape: each in the intake table, the new columns gone.
  const raw = new DatabaseSync(file);
  raw.exec('ALTER TABLE runs DROP COLUMN slot; ALTER TABLE runs DROP COLUMN machine; DROP TABLE tries');
  const put = (n, v) => raw.prepare('INSERT INTO intake (name,value) VALUES (?,?)').run(n, v);
  put('place:A#1', 'remote'); put('place:B#1', 'burst:cell-1'); put('cell:goes:C#1', '1700000000000'); put('place:D#1', 'remote'); put('cell:goes:D#1', '1'); put('place:GONE#1', 'remote');
  raw.close();
  for (let i = 0; i < 2; i++) {
    const db = open(file);
    assert.equal(db.kv('place:A#1'), 'remote', 'a live run keeps its slot');
    assert.equal(db.kv('place:B#1'), 'burst:cell-1');
    assert.equal(db.kv('cell:goes:C#1'), '1');
    assert.equal(db.kv('place:C#1'), null, 'a run that goes on and has no place is local');
    assert.equal(db.run('C#1').slot, 'local+goes');
    assert.equal(db.run('D#1').slot, null, 'an ended run keeps no slot');
    assert.deepEqual(db.kvKeys('place:'), ['place:A#1', 'place:B#1']);
    assert.deepEqual(db.kvKeys('cell:goes:'), ['cell:goes:C#1']);
    assert.equal(db.slotRowsLeft(), 0, 'no row is left in the intake table');
    db.close(); // the second open finds the shape whole and changes nothing
  }
  const db = open(file);
  assert.equal(db.kvDelete('place:A#1'), true);
  assert.equal(db.run('A#1').slot, null);
  assert.equal(db.kvDelete('place:A#1'), false);
  db.close();
});

test('slots check --unnamed counts a step sent with no named try, a try of an unknown machine, an open try of a dead run, and a missing send', async () => {
  const { checkUnnamed } = await import('../src/tries.mjs');
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  assert.equal(checkUnnamed(db), 1, 'no agent step was sent in the last 24 hours');
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'x' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
  db.recordInputs('T-1#1', 's1', { prompt: 'p' });
  assert.equal(checkUnnamed(db), 1, 'a prompt was stored and no try names the machine and the sheet');
  sheetsFor(db, ['engine Mac']);
  const id = db.tryOpen({ run: 'T-1#1', step: 's1', ticket: 'T-1', machine: 'engine Mac', sheet: 'h-engineMac' });
  assert.equal(checkUnnamed(db), 0, 'the step has a named try');
  db.tryEnd(id, 'done');
  assert.equal(checkUnnamed(db), 0);
  db.tryOpen({ run: 'T-1#1', step: 's1', ticket: 'T-1', machine: 'cell:gone', sheet: 'h-x' });
  assert.equal(checkUnnamed(db), 1, 'a try of a cell the engine does not know, with a sheet it did not keep: counted once');
  assert.equal(checkUnnamed(db, { cells: [{ id: 'gone' }] }), 1, 'the unkept sheet still counts');
  db.moveRun('T-1#1', ['running'], 'cancelled');
  assert.equal(checkUnnamed(db), 2, 'an open try of an ended run');
  db.triesRestart();
  assert.equal(checkUnnamed(db), 1);
  t += 25 * 3_600_000;
  assert.equal(checkUnnamed(db), 1, 'a day later no step was sent in the last 24 hours');
});

test('slots check --unnamed counts no try of a cell that is gone while the engine keeps its sheet', async () => {
  const { checkUnnamed } = await import('../src/tries.mjs');
  const db = open(':memory:', { now: () => 1e12 });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'x' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
  db.recordInputs('T-1#1', 's1', { prompt: 'p' });
  sheetsFor(db, ['cell:old']);
  db.tryEnd(db.tryOpen({ run: 'T-1#1', step: 's1', ticket: 'T-1', machine: 'cell:old', sheet: 'h-cellold' }), 'done');
  assert.equal(checkUnnamed(db, { cells: [] }), 0, 'the cell is gone from the list of live cells; its sheet is kept');
});

test('slots check --unnamed does not count a step sent before the first try was written', async () => {
  const { checkUnnamed } = await import('../src/tries.mjs');
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'x' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
  db.recordInputs('T-1#1', 'old', { prompt: 'p' });
  t += 3_600_000; // the release: tries are written from here
  sheetsFor(db, ['engine Mac']);
  db.recordInputs('T-1#1', 'first', { prompt: 'p' });
  db.tryOpen({ run: 'T-1#1', step: 'first', ticket: 'T-1', machine: 'engine Mac', sheet: 'h-engineMac' });
  t += 1000;
  db.recordInputs('T-1#1', 'new', { prompt: 'p' });
  assert.equal(checkUnnamed(db), 1, 'a step sent after the first try with no try counts');
  db.tryOpen({ run: 'T-1#1', step: 'new', ticket: 'T-1', machine: 'engine Mac', sheet: 'h-engineMac' });
  assert.equal(checkUnnamed(db), 0, 'the step sent before the first try is not counted');
});

test('a lacked try of an older engine refuses nothing: the step is sent to the other machine', async () => {
  const { inputsHash } = await import('../src/tries.mjs'), { hashOf } = await import('../src/sheets.mjs');
  const w = world(), rig = agentRig(w, 'ok');
  try {
    sheetsFor(rig.db, ['engine Mac', 'other Mac']);
    const ticket = rig.db.ticket('T-1');
    const id = rig.db.tryOpen({ run: 'T-1#1', step: 's1', ticket: 'T-1', machine: 'other Mac', sheet: hashOf(JSON.parse(rig.db.sheetRows().find(r => r.machine === 'other Mac').body)), needs: [], inputs: inputsHash(rig.db, ticket) });
    rig.db.tryEnd(id, 'lacked', 'it needs the engine', 'ticket');
    const out = await rig.go();
    assert.equal(out.status, 'done');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'the step went to the other Mac');
  } finally { rig.done(); }
});

// FAKE_SAY is set after the rig took its copy of the environment, so the rig's own done() takes it out again.
const say = (w, answer) => { const rig = agentRig(w, 'say'); process.env.FAKE_SAY = JSON.stringify(answer); return rig; };

test('a blocked answer that names a passing fault moves the run nowhere, and a real need still moves it', async () => {
  const words = ['The push screen did not answer, so the word list could not be fetched.', 'The shared GitHub rate limit is used up until the reset.', 'The network is unreachable: connection timed out.', 'gh said Bad credentials, so the sign-in is not valid.'];
  for (const [i, reason] of words.entries()) for (const needs of [['push-screen'], ['board-data'], ['engine']]) {
    const w = world(), rig = say(w, { status: 'blocked', needs, result: reason });
    try {
      const e = await rig.go().catch(x => x);
      assert.equal(e.kind, 'transient', `${i} ${needs}: ${e.message}`);
      assert.notEqual(e.lacks, true, `${i} ${needs}`);
      assert.equal(moved(rig.db, 'T-1#1'), null, `${i} ${needs}: the run failed nowhere`);
      assert.equal(rig.db.triesSince(0).filter(t => t.ended === 'lacked').length, 0, `${i} ${needs}: no lacked try`);
    } finally { rig.done(); }
  }
  const w = world(), rig = say(w, { status: 'blocked', needs: ['desktop-app'], result: 'It needs a desktop app to open.' });
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.lacks, true, e.message);
    assert.match(moved(rig.db, 'T-1#1'), /^other: It needs a desktop app to open\./);
  } finally { rig.done(); }
});

test('a need name that is not on the list of needs still moves the run to the next place', async () => {
  const w = world(), rig = say(w, { status: 'blocked', needs: ['made-up-lab'], result: 'It needs a lab.' });
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.message, 'the other machine could not run this step (It needs a lab.), so the run goes to this machine');
    assert.match(moved(rig.db, 'T-1#1'), /^other: It needs a lab\./);
  } finally { rig.done(); }
});

test('a step that needs an app its block lacks: the app is added and the step starts again with no question; an app the settings lack is one question that names it', async () => {
  const ask = app => ({ status: 'blocked', needs: { app }, result: `It needs the app ${app}.` });
  const run = async (answer, body) => {
    const w = world(), rig = agentRig(w, 'say', undefined, body, {}, { browser: { apps: { shop: { address: 'https://shop.example.com' } } } });
    process.env.FAKE_SAY = JSON.stringify(answer);
    return { rig, e: await rig.go().catch(x => x) };
  };
  const a = await run(ask('shop'), 'Add a file');
  try {
    assert.equal(a.e.kind, 'transient', a.e.message);
    assert.notEqual(a.e.lacks, true);
    assert.deepEqual(readBrowser(a.rig.db.ticket('T-1').body).value.apps, ['shop'], 'the block holds the app now');
    assert.equal(a.rig.db.triesSince(0).filter(t => t.ended === 'lacked').length, 0, 'no lacked try: the step is not sent elsewhere');
    assert.equal(a.rig.db.openQuestion('T-1'), null, 'no question');
  } finally { a.rig.done(); }
  const odd = await run(ask('moon'), 'Add a file');
  try {
    assert.equal(odd.e.blocked, true);
    assert.match(odd.e.question.text, /moon/);
    assert.equal(readBrowser(odd.rig.db.ticket('T-1').body).found, false, 'the text is unchanged');
  } finally { odd.rig.done(); }
});

// What the sheet of the other Mac says it has, beside its fixed names.
const otherSheet = (db, has) => db.sheetPut({ machine: 'other Mac', hash: 'h-other', body: JSON.stringify({ os: 'mac', repos: ['r'], minutes: 90, browser: false, board: false, rewrite: false, vault: false, build: 'r1', ...has }), sent: true });

test('a step that lost the live engine waits on the other Mac with no try charged, and leaves only after too many waits in a row', async () => {
  const w = world(), rig = agentRig(w, 'needs');
  try {
    otherSheet(rig.db, { engine: true });
    for (let i = 1; i <= 5; i++) {
      const e = await rig.go().catch(x => x);
      assert.equal(e.kind, 'transient', `${i}: ${e.message}`);
      assert.deepEqual([e.remote, e.lacks, e.retryAt], [true, undefined, rig.now() + 30_000], `wait ${i}`);
      assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote');
      assert.equal(moved(rig.db, 'T-1#1'), null);
    }
    assert.equal(rig.db.triesSince(0).filter(t => t.ended === 'lacked').length, 0);
    const last = await rig.go().catch(x => x);
    assert.equal(last.lacks, true, last.message);
    assert.match(moved(rig.db, 'T-1#1'), /^other: it needs the 1Password sign-in/);
  } finally { rig.done(); }
});

test('a step that needs the engine on a Mac whose sheet lacks it moves the run on', async () => {
  const w = world(), rig = agentRig(w, 'needs');
  try {
    otherSheet(rig.db, {});
    const e = await rig.go().catch(x => x);
    assert.equal(e.lacks, true, e.message);
    assert.match(moved(rig.db, 'T-1#1'), /^other: /);
  } finally { rig.done(); }
});

test('a run the other Mac refused leaves one row with the reason when it works here, and a run that never failed leaves none', async () => {
  const w = world(), rig = agentRig(w, 'needs');
  try {
    await assert.rejects(rig.go(), e => e.lacks === true);
    assert.deepEqual(rig.db.fallRows(24), [], 'nothing before it works here');
    await rig.go();
    await rig.go();
    const rows = rig.db.fallRows(24);
    assert.deepEqual(rows.map(r => [r.run, r.ticket, r.step]), [['T-1#1', 'T-1', 's1']]);
    assert.match(rows[0].why, /it needs the 1Password sign-in/);
  } finally { rig.done(); }
  const clean = world(), fine = agentRig(clean, 'ok');
  try {
    await fine.go();
    fine.db.kvDelete(`${PLACE}T-1#1`);
    await fine.go();
    assert.equal(fine.here.length, 1, 'the second step ran here');
    assert.deepEqual(fine.db.fallRows(24), []);
  } finally { fine.done(); }
});

test('a step over the limit of the other Mac leaves its row as one only this Mac could do', async () => {
  const w = world(), rig = agentRig(w, 'ok', undefined, undefined, { timeoutMin: 5 });
  try {
    await assert.rejects(rig.go(), e => e.lacks === true);
    assert.deepEqual(failedAt(rig.db, 'T-1#1').map(f => [f.at, f.needs]), [['other', ['longer-limit']]]);
    await rig.go();
    assert.deepEqual(rig.db.fallRows(24).map(r => [r.run, r.must]), [['T-1#1', 1]]);
  } finally { rig.done(); }
});

const askBrowser = async (app, sheet) => {
  const w = world(), rig = agentRig(w, 'browser', undefined, 'Add a file', {}, { browser: { apps: { shop: { address: 'https://shop.example.com', ...app } } } });
  if (sheet) otherSheet(rig.db, sheet);
  const e = await rig.go().catch(x => x);
  return { rig, e, block: readBrowser(rig.db.ticket('T-1').body) };
};

test('a step that needs the browser with no block gets the app of its repository and starts again on a Mac that has the browser', async () => {
  const { rig, e, block } = await askBrowser({ repo: 'r' }, { browser: true });
  try {
    assert.equal(e.kind, 'transient', e.message);
    assert.notEqual(e.lacks, true);
    assert.deepEqual(block.value.apps, ['shop']);
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote');
    assert.equal(moved(rig.db, 'T-1#1'), null);
  } finally { rig.done(); }
});

test('a step that needs the browser gets the app of its repository and moves on from a Mac without the browser', async () => {
  const { rig, e, block } = await askBrowser({ repo: 'r' });
  try {
    assert.equal(e.lacks, true, e.message);
    assert.deepEqual(block.value.apps, ['shop']);
    assert.match(moved(rig.db, 'T-1#1'), /^other: /);
  } finally { rig.done(); }
});

test('a step that needs the browser with no app of its repository leaves the ticket text alone and moves on', async () => {
  const { rig, e, block } = await askBrowser({ repo: 'another' }, { browser: true });
  try {
    assert.equal(e.lacks, true, e.message);
    assert.equal(block.found, false);
    assert.match(moved(rig.db, 'T-1#1'), /^other: /);
  } finally { rig.done(); }
});

// Chrome jobs on the other Mac (made-up app on 127.0.0.1): the job is named by its run, its run line comes back once, and the agent is told the address.
const SHOP = 'http://127.0.0.1:4100/', SHOP_BODY = 'Open the shop.\n```browser\n{"apps":["shop"]}\n```\n';
const chromeRig = (w, mode, { answer, place = 'remote', labels = ['needs:signed-in-browser'] } = {}) => {
  const state = join(w.root, 'state');
  const rig = agentRig(w, mode, answer, SHOP_BODY, {}, { db: join(state, 'engine.db'), browser: { apps: { shop: { address: SHOP } } } });
  rig.db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'Add a file', body: SHOP_BODY, labels });
  rig.db.kv(`${PLACE}T-1#1`, place);
  const lines = () => { try { return readFileSync(join(state, 'browser-runs.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)); } catch { return []; } };
  return { ...rig, lines };
};

test('two jobs for the other Mac carry their own run names, though both steps are named alike', async () => {
  const w = world(), rig = chromeRig(w, 'ok');
  try {
    await rig.go();
    rig.again('T-1#2');
    rig.db.kv(`${PLACE}T-1#2`, 'remote');
    await rig.go('T-1#2');
    assert.deepEqual(w.said().filter(l => l.startsWith('browser ')), ['browser T-1#1', 'browser T-1#2']);
  } finally { rig.done(); }
});

test('the job for the other Mac carries the settings of the browser app its ticket names', async () => {
  const w = world(), rig = chromeRig(w, 'ok');
  try {
    await rig.go();
    const apps = w.said().filter(l => l.startsWith('browser-apps ')).map(l => JSON.parse(l.slice('browser-apps '.length)));
    assert.deepEqual(apps, [{ shop: { address: SHOP } }]);
  } finally { rig.done(); }
});

for (const [end, mode, answer] of [['done', 'ok'], ['blocked', 'other'], ['failed', 'fail']]) {
  test(`the run line of a job that ended ${end} on the other Mac is once in the engine's file`, async () => {
    const w = world(), rig = chromeRig(w, mode);
    try {
      await rig.go().catch(() => {});
      const mine = rig.lines().filter(l => l.run === 'T-1#1' && l.machine === 'other Mac');
      assert.equal(mine.length, 1, JSON.stringify(rig.lines()));
      assert.deepEqual([mine[0].keys, mine[0].app], [true, 'shop']);
    } finally { rig.done(); }
  });
}

test('a step on the engine Mac with the browser is told the name and the address of the app of its ticket', async () => {
  const w = world(), rig = chromeRig(w, 'ok', { answer: 'RESULT: {"status":"done","result":"ran here"}\n', place: 'here' });
  try {
    await rig.go();
    assert.match(rig.prompts[0], /shop is at http:\/\/127\.0\.0\.1:4100\//);
  } finally { rig.done(); }
});
