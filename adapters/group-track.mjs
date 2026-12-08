// Every child that runs in a process group of its own (an agent CLI, a repo.check, a shell step, git, gh) is tracked
// here. A kill of the job's group does not reach them, so: (1) the job's killAgents and onLost read the shared set,
// and (2) one small watcher process outside both ends every tracked group once the job's pid is gone (a SIGKILL
// cannot be caught). The watcher starts on the first tracked child and learns of each group over its stdin.
import { spawn } from 'node:child_process';

export const groups = (globalThis[Symbol.for('outcome-factory.agent-groups')] ??= new Set());

const WATCHER = `const job = Number(process.argv[1]);
const groups = new Set();
const alive = p => { try { process.kill(p, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
let buf = '';
process.stdin.on('data', d => {
  buf += d; const lines = buf.split('\\n'); buf = lines.pop();
  for (const l of lines) { const n = Number(l.slice(1)); if (l[0] === '+') groups.add(n); else groups.delete(n); }
});
process.stdin.on('error', () => {});
const killAll = () => { for (const g of groups) { try { process.kill(-g, 'SIGKILL'); } catch {} } };
setInterval(() => {
  for (const g of groups) { try { process.kill(-g, 0); } catch (e) { if (e.code === 'ESRCH') groups.delete(g); } }
  if (!alive(job)) { killAll(); process.exit(); }
}, 300);`;

let watcher;
const tell = line => {
  if (!watcher || watcher.exitCode !== null || !watcher.stdin.writable) {
    watcher = spawn(process.execPath, ['-e', WATCHER, String(process.pid)], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    watcher.on('error', () => {}); watcher.stdin.on('error', () => {});
    watcher.unref(); watcher.stdin.unref?.();
    for (const g of groups) watcher.stdin.write(`+${g}\n`);
  }
  try { watcher.stdin.write(line); } catch {}
};

// Track a spawned detached child (its pid is its group id) until it exits.
export function trackGroup(p) {
  if (!p.pid) return; // the spawn failed
  groups.add(p.pid);
  tell(`+${p.pid}\n`);
  p.on('exit', () => { groups.delete(p.pid); tell(`-${p.pid}\n`); });
}
