// Git starts its own cleanup (`git maintenance run --auto`) beside each fetch and commit, and takes no lock for it: on a busy
// repository about 30 full repacks ran at once, each for minutes, and the machine's load went over 140 (2026-12-26). So no git call of
// the engine or of an agent's session starts one (adapters/exec.mjs, adapters/agent/push-guard.mjs), and the engine runs it here once an
// hour, one repository after another. `--auto` keeps git's own limits: a repository with little to clean is left alone.
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { run as outboundRun } from '../adapters/outbound.mjs';

const TIMEOUT = 20 * 60_000;
const git = (dir, args, o) => outboundRun({ call: 'git-cleanup', target: basename(dir) }, 'git', args, o);

export async function cleanRepos(paths, { run = git, log = m => console.error(m) } = {}) {
  let cleaned = 0; const failed = [];
  for (const path of new Set(paths.filter(p => p && existsSync(p)))) {
    // In the foreground, so the next one starts only when this one is done.
    try { await run(path, ['-C', path, '-c', 'maintenance.autoDetach=false', '-c', 'gc.autoDetach=false', 'maintenance', 'run', '--auto', '--quiet'], { timeout: TIMEOUT }); cleaned++; }
    catch (e) { const why = String(e.message ?? e).split('\n')[0].slice(0, 200); log(`git cleanup: ${path}: ${why}`); failed.push(`${path}: ${why}`); }
  }
  // After every repository was tried, so the pass fails and its alarm can be raised (alarmed() in bin/of.mjs).
  if (failed.length) throw new Error(`git cleanup failed in ${failed.length} of ${cleaned + failed.length} repositories: ${failed.join('; ')}`);
  return cleaned;
}
