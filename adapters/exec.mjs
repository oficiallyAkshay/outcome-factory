// Run a command and collect its output. Every adapter that calls a CLI uses this one function.
import { spawn } from 'node:child_process';

export function exec(cmd, args, { input, cwd, env, timeout = 30 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => p.kill('SIGTERM'), timeout);
    p.stdout.on('data', d => (out += d));
    p.stderr.on('data', d => (err += d));
    p.on('error', e => { clearTimeout(timer); reject(e); });
    p.on('close', code => {
      clearTimeout(timer);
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
