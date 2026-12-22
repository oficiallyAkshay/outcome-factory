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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const PLACE = 'place:'; // place:<run id> = 'remote' (the intake table): the run's agent steps go to the other machine
export const DOWN = 'remote:down'; // until this time (ms) no new run is placed there: its last job was not taken
export const HERE = 'here:'; // here:<ticket id> = why the other machine could not run its step: the ticket's runs stay on this machine
export const NOT_TAKEN = new Set([2, 3, 10]); // the command's exit codes for a job that never started: a call it does not accept, no room, a refusal
const KEEP = 4 * 1024 * 1024;
const JOB_LINE = /\bjob ([A-Za-z0-9_-]{6,64}) is (queued|running)\b/;

// The settings as the engine uses them, or null when remote slots are off (none, or 0 slots).
export function remoteOf(r) {
  if (!r || !Array.isArray(r.cmd) || !r.cmd.length || !(r.slots > 0)) return null;
  return { cmd: r.cmd.map(String), slots: r.slots, repos: r.repos ?? [], timeoutMin: r.timeoutMin ?? 120, downSec: r.downSec ?? 300, ...(r.home && { home: String(r.home) }), ...(r.homeDir && { homeDir: String(r.homeDir) }) };
}

// How the agent there says the step needs this machine: the engine then runs it here and asks nobody.
const needsHere = ' When the step needs an app, a sign-in or a file that this machine lacks and the engine machine has, end with status "blocked", "needs": "engine" and the reason in "result": the engine runs the step on its own machine and asks nobody.';

// What the agent on the other machine must know: its checkout is not the engine's, so only what it pushes comes back.
// Its RESULT line names its last commit: the engine checks that the branch it fetches back holds it (adapters/agent/cli.mjs).
export const remoteNote = branch => `\nYou run on another machine, in a fresh checkout of the branch ${branch}. Commit your work and push it with \`git push origin HEAD:${branch}\` before you write the RESULT line: work that is not pushed is lost. A file outside the repository does not come back. Put the full id of your last commit in the RESULT line as "commit", or "commit": null when you made no commit. A push that is refused says why: fix that and push again; if you cannot, end failed with the reason.${needsHere}\n`;

// The same for a run with no repository of its own: it works there in a checkout of the home repository and pushes nothing.
export const homeNote = `\nYou run on another machine, in a checkout that is not yours to change: commit nothing and push nothing there. Your answer is the text you write, ending with the RESULT line.${needsHere}`;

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
