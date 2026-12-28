// A command proof runs a script from a managed repo checkout (<home>/.outcome-factory/repos/<name>). A checkout that fell behind
// its remote lacks the script, and every read fails the same way. Before the command runs, each checkout it names is fetched and
// fast-forwarded. An untracked file or an edit the update leaves alone does not block it; one that cannot fast-forward gives a reason, and the proof's check-in is unread with it.
import { homedir } from 'node:os';
import { join, basename } from 'node:path';
import { existsSync } from 'node:fs';
import { run as outboundRun } from '../adapters/outbound.mjs';
import { reEscape } from './text.mjs';

const esc = reEscape;
const SYNC_TIMEOUT = 60_000;

// The names of the managed checkouts a command's text points into ($HOME, ${HOME}, ~ or the home folder itself).
export function checkoutsIn(command, home = homedir()) {
  const re = new RegExp(`(?:\\$\\{?HOME\\}?|~|${esc(home)})/\\.outcome-factory/repos/([A-Za-z0-9][A-Za-z0-9._-]*)`, 'g');
  return [...new Set([...String(command ?? '').matchAll(re)].map(m => m[1]))];
}

const git = (dir, args) => outboundRun({ call: 'repo-sync', target: basename(dir) }, 'git', args, { cwd: dir, timeout: SYNC_TIMEOUT });

// Fetch and fast-forward each checkout the command names. Returns null when all are current, else the reason one is not.
export async function syncCheckouts(command, { home = homedir(), run = git, fault = {} } = {}) {
  for (const name of checkoutsIn(command, home)) {
    const dir = join(home, '.outcome-factory', 'repos', name);
    if (!existsSync(join(dir, '.git'))) continue;
    try {
      await run(dir, ['fetch', '--quiet', 'origin']);
      // A detached head has no upstream: follow the remote's default branch instead.
      const detached = (await run(dir, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? '').toString().trim() === 'HEAD';
      await run(dir, ['merge', '--ff-only', '--quiet', detached ? 'origin/HEAD' : '@{upstream}']);
    } catch (e) {
      // git refuses a fast-forward only when an uncommitted edit clashes with the update, or the history diverged.
      const dirty = /would be overwritten|local changes|untracked working tree/i.test(String(e.message ?? e));
      fault.code = dirty ? 'checkout-dirty' : 'checkout-behind';
      return `the ${name} checkout could not be fast-forwarded: ${String(e.message ?? e).split('\n')[0].slice(0, 200)}`;
    }
  }
  return null;
}
