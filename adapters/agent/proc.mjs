// Run an agent CLI in its own process group, so a timeout kills the whole tree:
// SIGTERM to the group, then SIGKILL after a grace period. A timeout always settles, even if an orphan holds a pipe.
// silent (ms, 0 = off): a process alive with no output on stdout or stderr for that long is stopped the same way,
// and its error is of kind 'silent' (a hung run, not a slow one).
import { spawn } from 'node:child_process';
import { trackGroup } from '../group-track.mjs';

const MAX_TIMER = 2 ** 31 - 1; // a larger setTimeout delay fires after 1 ms
export function runTree(cmd, args, { cwd, env, input, timeout = 30 * 60_000, silent = 0, grace = 5000, onStdout, signal } = {}) {
  timeout = Math.min(timeout, MAX_TIMER); silent = Math.min(silent, MAX_TIMER); grace = Math.min(grace, MAX_TIMER);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error(`${cmd} aborted`), { aborted: true }));
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    trackGroup(p);
    let out = '', err = '', settled = false, hard;
    const group = sig => { try { process.kill(-p.pid, sig); } catch {} };
    const settle = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(hard); clearTimeout(quiet); signal?.removeEventListener('abort', onAbort); fn(v); };
    let fault, quiet;
    const stop = e => {
      if (fault) return;
      fault = e; clearTimeout(quiet);
      group('SIGTERM');
      hard = setTimeout(() => { group('SIGKILL'); p.stdout.destroy(); p.stderr.destroy(); settle(reject, Object.assign(fault, { out, err })); }, grace);
    };
    const timer = setTimeout(() => stop(Object.assign(new Error(`${cmd} timed out after ${timeout} ms`), { timedOut: true })), timeout);
    const heard = () => { if (!silent || fault) return; clearTimeout(quiet); quiet = setTimeout(() => stop(Object.assign(new Error(`${cmd} silent for ${silent} ms`), { silent: true, kind: 'silent' })), silent); };
    // An abort (the caller left: a deadline, a closed tab) kills the whole group at once and settles the call.
    const onAbort = () => { group('SIGKILL'); p.stdout.destroy(); p.stderr.destroy(); settle(reject, Object.assign(new Error(`${cmd} aborted`), { aborted: true, out, err })); };
    signal?.addEventListener('abort', onAbort, { once: true });
    heard();
    p.stdout.on('data', d => { out += d; heard(); onStdout?.(d); });
    p.stderr.on('data', d => { err += d; heard(); });
    p.on('error', e => settle(reject, e));
    p.on('close', code => {
      if (fault) { group('SIGKILL'); return settle(reject, Object.assign(fault, { out, err })); }
      code === 0 ? settle(resolve, out) : settle(reject, Object.assign(new Error(`${cmd} exited ${code}: ${err.trim().slice(-500)}`), { code, out, err }));
    });
    p.stdin.on('error', () => {});
    p.stdin.end(input ?? '');
  });
}
