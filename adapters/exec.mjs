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
      code === 0 ? resolve(out) : reject(Object.assign(new Error(`${cmd} exited ${code}: ${err.slice(-500)}`), { code, out, err }));
    });
    p.stdin.on('error', () => {}); // a command may exit before it reads its input (EPIPE); its exit code decides
    p.stdin.end(input ?? '');
  });
}
