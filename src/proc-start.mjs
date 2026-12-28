// The start time of a process, as `ps` prints it: with the pid it names one process, so a reused pid is not mistaken for it.
import { execFileSync } from 'node:child_process';

export function startOf(pid) {
  try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; }
  catch { return null; }
}

// Stop the process group of the job a run row names, only if that process is still the one the row recorded.
export function reapJob(run, self = process.pid) {
  const pid = run?.job_pid;
  if (!pid || pid === self || !run.job_started || startOf(pid) !== run.job_started) return false;
  try { process.kill(-pid, 'SIGKILL'); return true; } catch { return false; }
}

// Whether a process with this number runs. Permission denied means it runs and is not ours; a bad number reads dead.
export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
