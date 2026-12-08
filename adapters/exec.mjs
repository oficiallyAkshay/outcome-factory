// Run a command and collect its output. Every adapter that calls a CLI uses this one function.
import { spawn } from 'node:child_process';
import { trackGroup } from './group-track.mjs';

export function exec(cmd, args, { input, cwd, env, timeout = 30 * 60_000, grace = 5000, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error(`${cmd} aborted`), { aborted: true }));
    // Its own process group, so a timeout stops what the command started: SIGTERM to the group, then SIGKILL after
    // a grace period, and the call settles even if a child that ignores both or an orphan holds the pipes.
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    trackGroup(p); // a kill of the job group, or the job's death, must reach this group too
    let out = '', err = '', settled = false, hard;
    const group = sig => { try { process.kill(-p.pid, sig); } catch {} };
    const timer = setTimeout(() => {
      group('SIGTERM');
      hard = setTimeout(() => {
        group('SIGKILL');
        p.stdout.destroy(); p.stderr.destroy();
        if (!settled) { settled = true; reject(Object.assign(new Error(`${cmd} timed out after ${timeout} ms`), { timedOut: true, out, err })); }
      }, grace);
    }, timeout);
    // An abort (the caller left) stops the command's group at once and settles the call.
    const onAbort = () => { group('SIGKILL'); clearTimeout(timer); clearTimeout(hard); p.stdout.destroy(); p.stderr.destroy(); if (!settled) { settled = true; reject(Object.assign(new Error(`${cmd} aborted`), { aborted: true, out, err })); } };
    signal?.addEventListener('abort', onAbort, { once: true });
    p.stdout.on('data', d => (out += d));
    p.stderr.on('data', d => (err += d));
    p.on('error', e => { clearTimeout(timer); clearTimeout(hard); if (!settled) { settled = true; reject(e); } });
    p.on('close', code => {
      clearTimeout(timer); clearTimeout(hard); signal?.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      if (hard) { group('SIGKILL'); return reject(Object.assign(new Error(`${cmd} timed out after ${timeout} ms`), { timedOut: true, out, err })); }
      // The error keeps the tail of both streams: a hook often prints its reason to stdout and only "failed" to stderr.
      // A long run of passing lines can push the reason out of the tail, so the failure lines come first.
      const all = `${out}\n${err}`.replace(/\x1b\[[0-9;]*m/g, '').trim();
      const fails = all.split('\n').filter(l => /\bnot ok\b|\bfail(ed|ure|s)?\b|\berror\b|\b(aborted|rejected|refused)\b|[✗✖]/i.test(l) && !/^\s*ok\b/.test(l));
      const head = fails.length ? `${fails.slice(0, 40).join('\n').slice(0, 2000)}\n...\n` : '';
      const tail = head + all.slice(-2000);
      code === 0 ? resolve(out) : reject(Object.assign(new Error(`${cmd} exited ${code}: ${tail}`), { code, out, err }));
    });
    p.stdin.on('error', () => {}); // a command may exit before it reads its input (EPIPE); its exit code decides
    p.stdin.end(input ?? '');
  });
}
