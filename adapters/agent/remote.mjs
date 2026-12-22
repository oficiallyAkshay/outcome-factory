// Remote slots: an agent step that runs on another machine through one command the person plugs in (adapters.agent.remoteSlots).
// The command is a job runner with this shape (poolshark's `run --repo --branch` is one):
//   <cmd...> run --kind judgment --repo <name> --branch <branch> --timeout <minutes> [--permission-mode <mode>] [--model <id>] [--caller <id>]
//     the prompt on stdin, the agent's answer on stdout. It works in its own fresh checkout of <branch> and pushes only that branch.
//     Exit 0: done. Exit 2, 3 or 10: the job was not taken (a call the command does not accept, no room or no reach, a refusal).
//     Any other code: the job failed.
//     A stderr line "job <id> is queued" or "job <id> is running" names the job.
//   <cmd...> cancel <id>
//     stops that job on the other machine.
// The engine keeps the ticket's branch on the remote before the step and fast-forwards its own worktree after it, so every later
// step (the checks, the push, the pull request) reads the work as if the agent had run here.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parseResult } from './result.mjs';

export const PLACE = 'place:'; // place:<run id> = 'remote' (the intake table): the run's agent steps go to the other machine
export const DOWN = 'remote:down'; // until this time (ms) no new run is placed there: its last job was not taken
export const HERE = 'here:'; // here:<ticket id> = why the other machine could not run its step: the ticket's runs stay on this machine
export const NOT_TAKEN = new Set([2, 3, 10]); // the command's exit codes for a job that never started: a call it does not accept, no room, a refusal
const KEEP = 4 * 1024 * 1024;
const JOB_LINE = /\bjob ([A-Za-z0-9_-]{6,64}) is (queued|running)\b/;

// The settings as the engine uses them, or null when remote slots are off (none, or 0 slots).
export function remoteOf(r) {
  if (!r || !Array.isArray(r.cmd) || !r.cmd.length || !(r.slots > 0)) return null;
  return { cmd: r.cmd.map(String), slots: r.slots, repos: r.repos ?? [], timeoutMin: r.timeoutMin ?? 120, downSec: r.downSec ?? 300, ...(r.home && { home: String(r.home) }), ...(r.homeDir && { homeDir: String(r.homeDir) }), ...(r.pictures === true && { pictures: true }) };
}

// How the agent there says the step needs this machine: the engine then runs it here and asks nobody.
const needsHere = ' When the step needs an app, a sign-in or a file that this machine lacks and the engine machine has, end with status "blocked", "needs": "engine" and the reason in "result": the engine runs the step on its own machine and asks nobody.';

// A runner that lets a job push only its ticket branch refuses a brief that names a second push, so the pictures push is told
// only when the settings say the runner takes it (remoteSlots.pictures).
const NO_PICTURES = 'A picture does not come back from this machine: when the step needs a screenshot, end blocked with "needs": "engine" as above.\n';

// What the agent on the other machine must know: its checkout is not the engine's, so only what it pushes comes back.
// Its RESULT line names its last commit: the engine checks that the branch it fetches back holds it (adapters/agent/cli.mjs).
export const remoteNote = (branch, pictures = picturesBranch(branch)) => `\nYou run on another machine, in a fresh checkout of the branch ${branch}. Commit your work and push it with \`git push origin HEAD:${branch}\` before you write the RESULT line: work that is not pushed is lost. A file outside the repository does not come back. Put the full id of your last commit in the RESULT line as "commit", or "commit": null when you made no commit. A push that is refused says why: fix that and push again; if you cannot, end failed with the reason.${needsHere}\n${pictures ? picturesNote(pictures, branch) : NO_PICTURES}`;

// The same for a run with no repository of its own: it works there in a checkout of the home repository and pushes nothing but its pictures.
export const homeNote = pictures => `\nYou run on another machine, in a checkout that is not yours to change: commit nothing and push nothing there${pictures ? ', except as told here for pictures' : ''}. Your answer is the text you write, ending with the RESULT line.${needsHere}\n${pictures ? picturesNote(pictures) : NO_PICTURES}`;

// ---- Pictures --------------------------------------------------------------------------------------------------------------
// A picture the RESULT names (a build's screenshots, the picture of a choice or a finding) is a file the agent never commits to the
// ticket's branch. On the other machine it goes to a branch of its own, pictures/<ticket branch>, as one commit with no parent: no
// file of the repository comes with it, so no workflow runs on it. After the step the engine copies the named files into the run's
// folder at the same paths, hidden from git there, and deletes that branch. The ticket's branch and its pull request never hold them.
export const PICTURE = /\.(?:png|jpe?g|gif|webp|svg)$/i;
export const picturesBranch = branch => `pictures/${branch}`;
export const PICTURE_PUSH = pictures => 'I=$(git rev-parse --git-path of-pictures); GIT_INDEX_FILE="$I" git read-tree --empty; GIT_INDEX_FILE="$I" git add -f -- <the paths>; ' +
  `git push -q -f origin "$(git commit-tree "$(GIT_INDEX_FILE="$I" git write-tree)" -m pictures):refs/heads/${pictures}"`;
export const picturesNote = (pictures, branch) => `Pictures: each picture your RESULT names (a screenshot, the picture of a choice or a finding) is a file in your checkout, its path relative to the checkout's top folder. ${branch ? `Never commit it to ${branch}. ` : ''}` +
  `Before you write the RESULT line, push all of them at once to the branch ${pictures}, from the top folder, with this command (<the paths> is the list of their paths): \`${PICTURE_PUSH(pictures)}\`. A picture that is not pushed this way does not come back.\n`;

// The paths of the pictures a RESULT names, anywhere in it: relative paths inside the folder, never a data or web address.
export function namedPictures(text) {
  let r;
  try { r = parseResult(String(text ?? '')); } catch { return []; }
  const out = new Set();
  const walk = v => {
    if (typeof v === 'string') { const p = v.trim().replace(/^\.\//, ''); if (PICTURE.test(p) && !/^[a-z]+:/i.test(p) && !isAbsolute(p) && !p.split('/').includes('..')) out.add(p); }
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(r);
  return [...out];
}

// Copies the named pictures that are not in `into` from the branch `branch` of the remote (read through the git folder `gitDir`) into
// `into`, then deletes that branch. `hide`: the copied files are added to the worktree's ignore list first, so no `git add` takes them.
// A remote that cannot be read or fetched is tried `tries` times, then the error is a transfer fault (`transfer`, kind transient): the
// step waits and tries the transfer again, and the owner is asked nothing. A branch the agent did not push is no fault here: the
// pictures stay missing, and the checks of the RESULT send it back as for a local run. Returns the paths copied.
export async function bringPictures({ git, gitDir, into, remote = 'origin', branch, paths, hide = false, tries = 3 }) {
  const want = paths.filter(p => !existsSync(join(into, p)));
  if (!want.length) return [];
  const again = async (what, call) => {
    let last;
    for (let i = 0; i < tries; i++) { try { return await call(); } catch (e) { last = e; } }
    throw Object.assign(new Error(`the pictures of the step on the other machine did not come back (${what}): ${String(last?.message ?? last).slice(0, 300)}`), { kind: 'transient', transfer: true });
  };
  const ref = `refs/heads/${branch}`, local = `refs/of-pictures/${branch}`;
  if (!String(await again('reading the remote', () => git(['-C', gitDir, 'ls-remote', remote, ref]))).trim()) return [];
  await again('fetching them', () => git(['-C', gitDir, 'fetch', '-q', remote, `+${ref}:${local}`]));
  const there = new Set(String(await git(['-C', gitDir, 'ls-tree', '-r', '-z', '--name-only', local])).split('\0'));
  const got = want.filter(p => there.has(p));
  if (got.length) {
    if (hide) {
      const set = String(await git(['-C', into, 'config', '--worktree', '--path', '--get', 'core.excludesFile']).catch(() => '')).trim();
      const file = set || resolve(into, String(await git(['-C', into, 'rev-parse', '--git-path', 'info/exclude'])).trim());
      appendFileSync(file, got.map(p => `/${p.replace(/[\\*?[!#]/g, c => `\\${c}`)}\n`).join(''));
    }
    const gd = String(await git(['-C', gitDir, 'rev-parse', '--absolute-git-dir'])).trim();
    await git([`--git-dir=${gd}`, `--work-tree=${into}`, '-C', into, 'restore', `--source=${local}`, '--', ...got.map(p => `:(literal)${p}`)]);
  }
  await git(['-C', gitDir, 'update-ref', '-d', local]).catch(() => {});
  await git(['-C', gitDir, 'push', '-q', remote, `:${ref}`]).catch(() => {});
  return got;
}

// A process outside the job's group and without its tag: when the job's process is gone (a cancel ends it with a kill that cannot
// be caught) while the command still waits, it ends the command and cancels the job on the other machine.
const GUARD = `const [job, client, file, ...cmd] = process.argv.slice(1);
const alive = p => { try { process.kill(Number(p), 0); return true; } catch (e) { return e.code === 'EPERM'; } };
setInterval(() => {
  if (!alive(client)) process.exit();
  if (alive(job)) return;
  try { process.kill(-Number(client), 'SIGKILL'); } catch {}
  let id = ''; try { id = require('node:fs').readFileSync(file, 'utf8').trim(); } catch {}
  if (id) require('node:child_process').spawnSync(cmd[0], [...cmd.slice(1), 'cancel', id], { stdio: 'ignore', timeout: 120000 });
  try { require('node:fs').rmSync(require('node:path').dirname(file), { recursive: true, force: true }); } catch {}
  process.exit();
}, 1000);`;

// One agent step on the other machine. Resolves with the answer text. Rejects with `remoteDown` when the job was not taken (the
// step may run anywhere), `aborted` or `timedOut` when it was stopped here (the job there is cancelled), else with the fault.
// cwd: the run's worktree, a clone of the repository (a runner may read the repository and its remote from it).
// onNote(line): each line the command says while it waits (queued, running), for the card.
export function remoteCall({ cmd, cwd, repo, branch, prompt, model, timeoutMs, timeoutMin = 120, permissionMode, caller, signal, onNote, env = process.env, grace = 3 * 60_000, spawner = spawn }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error(`${cmd[0]} aborted`), { aborted: true }));
    const minutes = Math.max(1, Math.min(timeoutMin, Math.ceil((timeoutMs || timeoutMin * 60_000) / 60_000)));
    const args = [...cmd.slice(1), 'run', '--kind', 'judgment', '--repo', repo, '--branch', branch, '--timeout', String(minutes),
      ...(permissionMode ? ['--permission-mode', permissionMode] : []), ...(model ? ['--model', String(model)] : []), ...(caller ? ['--caller', caller] : [])];
    // Not the job's tag: the job's end must not kill the command before the guard has cancelled the job there.
    const clean = Object.fromEntries(Object.entries(env).filter(([k, v]) => k !== 'OF_JOB_TAG' && v !== undefined));
    const dir = mkdtempSync(join(tmpdir(), 'of-remote-')), idFile = join(dir, 'job');
    let child, guard, out = '', err = '', id = null, settled = false, timer;
    const tidy = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); try { guard?.kill('SIGKILL'); } catch {} rmSync(dir, { recursive: true, force: true }); };
    const settle = (fn, v) => { if (settled) return; settled = true; tidy(); fn(v); };
    const cancel = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      if (!id) return;
      try { spawner(cmd[0], [...cmd.slice(1), 'cancel', id], { ...(cwd && { cwd }), env: clean, stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch {}
    };
    const stop = e => { cancel(); settle(reject, Object.assign(e, { out: out.slice(-2000), err: err.slice(-2000) })); };
    const onAbort = () => stop(Object.assign(new Error(`${cmd[0]} aborted`), { aborted: true }));
    try { child = spawner(cmd[0], args, { ...(cwd && { cwd }), env: clean, stdio: ['pipe', 'pipe', 'pipe'], detached: true }); }
    catch (e) { return settle(reject, Object.assign(new Error(`the remote command did not start: ${e.message ?? e}`), { remoteDown: true })); }
    child.on('error', e => settle(reject, Object.assign(new Error(`the remote command did not start: ${e.message ?? e}`), { remoteDown: true })));
    if (child.pid) {
      try {
        guard = spawner(process.execPath, ['-e', GUARD, String(process.pid), String(child.pid), idFile, ...cmd], { env: clean, stdio: 'ignore', detached: true });
        guard.on('error', () => {}); guard.unref();
      } catch {}
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => stop(Object.assign(new Error(`${cmd[0]} gave no answer ${Math.round((minutes * 60_000 + grace) / 60_000)} minutes after the step began`), { timedOut: true, kind: 'transient' })), Math.min(minutes * 60_000 + grace, 2 ** 31 - 1));
    child.stdout.on('data', d => { out += d; if (out.length > 2 * KEEP) out = out.slice(-KEEP); });
    let line = '';
    child.stderr.on('data', d => {
      err = (err + d).slice(-8000);
      const lines = (line + d).split('\n'); line = lines.pop();
      for (const l of lines) {
        const m = JOB_LINE.exec(l);
        if (m && m[1] !== id) { id = m[1]; try { writeFileSync(idFile, id); } catch {} }
        if (m) { try { onNote?.(`${m[2] === 'queued' ? 'Queued' : 'Running'} on the other machine (job ${id})`); } catch {} }
      }
    });
    child.on('close', code => {
      // The reason is the command's first line (a call it does not accept) or its last (no room): both are kept.
      const told = err.trim().split('\n').map(l => l.trim()).filter(l => l && !JOB_LINE.test(l));
      const said = [...new Set([told[0], told.at(-1)].filter(Boolean))].join(' | ').slice(0, 600);
      if (code === 0) return settle(resolve, out);
      if (NOT_TAKEN.has(code)) return settle(reject, Object.assign(new Error(`the other machine took no job: ${said || 'no reason given'}`), { remoteDown: true }));
      settle(reject, Object.assign(new Error(`the job on the other machine failed (exit ${code}): ${said || out.slice(-600)}`), { code, out: out.slice(-2000), err: err.slice(-2000), kind: 'transient' }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt ?? '');
  });
}
