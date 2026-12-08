// Run an agent CLI in its own process group, so a timeout kills the whole tree:
// SIGTERM to the group, then SIGKILL after a grace period. A timeout always settles, even if an orphan holds a pipe.
import { spawn } from 'node:child_process';

// Every agent group this process started and that still runs. A cancel of the job stops them before the job ends:
// a group of its own is not reached by a kill of the job's group.
export const agentGroups = (globalThis[Symbol.for('outcome-factory.agent-groups')] ??= new Set());
export function killAgentGroups(sig = 'SIGKILL') {
  for (const pid of agentGroups) { try { process.kill(-pid, sig); } catch {} }
}

export function runTree(cmd, args, { cwd, env, input, timeout = 30 * 60_000, grace = 5000, onStdout } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    agentGroups.add(p.pid);
    p.on('exit', () => agentGroups.delete(p.pid));
    let out = '', err = '', settled = false, hard;
    const group = sig => { try { process.kill(-p.pid, sig); } catch {} };
    const settle = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(hard); fn(v); };
    const timer = setTimeout(() => {
      group('SIGTERM');
      hard = setTimeout(() => {
        group('SIGKILL');
        p.stdout.destroy(); p.stderr.destroy();
        settle(reject, Object.assign(new Error(`${cmd} timed out after ${timeout} ms`), { timedOut: true, out, err }));
      }, grace);
    }, timeout);
    p.stdout.on('data', d => { out += d; onStdout?.(d); });
    p.stderr.on('data', d => (err += d));
    p.on('error', e => settle(reject, e));
    p.on('close', code => {
      if (hard) { group('SIGKILL'); return settle(reject, Object.assign(new Error(`${cmd} timed out after ${timeout} ms`), { timedOut: true, out, err })); }
      code === 0 ? settle(resolve, out) : settle(reject, Object.assign(new Error(`${cmd} exited ${code}: ${err.trim().slice(-500)}`), { code, out, err }));
    });
    p.stdin.on('error', () => {});
    p.stdin.end(input ?? '');
  });
}
