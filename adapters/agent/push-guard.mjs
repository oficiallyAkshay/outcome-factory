// An agent run may push (owner, 2026-12-09: "give them push perms then duh"). Its git gets a hooks folder through the environment of
// that one session: no config file of the person or the repository is written. The pre-push hook (src/agent-push.mjs) lets only the
// run's branches out and reads them with the outbound screen. The pre-commit and commit-msg hooks (src/agent-commit.mjs) read each
// commit for private words and key-shaped lines as it is made. Each repository's own hooks still run, first. The folder bin/ goes first
// on the session's PATH: its `git` refuses a push that skips the hook, its `gh` reads each text and merge (./out-guard.mjs).
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec, gitEnv } from '../exec.mjs';
import { writeGuards } from '../../cell/receiver/outgoing.mjs';
import { repoSlug } from '../../src/roots.mjs';
import { heldFile } from '../../src/landing-step.mjs';

const HOOK = fileURLToPath(new URL('../../src/agent-push.mjs', import.meta.url));
const COMMIT = fileURLToPath(new URL('../../src/agent-commit.mjs', import.meta.url));
const OUT = fileURLToPath(new URL('./out-guard.mjs', import.meta.url));
const OTHERS = ['applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-merge-commit', 'prepare-commit-msg', 'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'post-rewrite', 'pre-auto-gc'];
const quoted = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
// The hook of the repository git runs in, as its own config names it (the session's variable and the option
// its `git` adds to a push are taken away to read it: a hook that found this folder again would start itself for ever).
const theirs = name => `d=$(env -u GIT_CONFIG_COUNT -u GIT_CONFIG_PARAMETERS git config --path core.hooksPath) || d="$(git rev-parse --git-common-dir)/hooks"\nh="$d/${name}"`;

const hooksOf = async dir => join(resolve(dir, String(await exec('git', ['-C', dir, 'rev-parse', '--absolute-git-dir'])).trim()), 'of-hooks');
// Did the guard refuse the last push of this worktree only for a protected path? Each start of an agent makes the folder new.
export const heldPush = async dir => existsSync(join(dir, '.git')) && existsSync(heldFile(join(await hooksOf(dir), 'settings.json')));

// The folder of the guarded git and gh, from what pushGuard returned.
export const guardBin = guard => join(guard.GIT_CONFIG_VALUE_0, 'bin');

// More names of the session's secret variables (the vault keys of a step placed on this machine, ./vault-keys.mjs): the hooks
// remember their values from the session's environment, so a commit or push that holds one is refused. Names only, never a value.
export function addSecretNames(guard, names) {
  const file = join(guard.GIT_CONFIG_VALUE_0, 'settings.json');
  const s = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...s, secretEnv: [...new Set([...(s.secretEnv ?? []), ...names])] }));
}

// dir: the run's worktree; settings: what the hooks read (settings.words: the private words for this repository, none when it is
// private; not set: the hooks read screen.wordsFile). Returns the environment that points the session's git at the guard.
export async function pushGuard(dir, settings) {
  if (!existsSync(join(dir, '.git'))) return null; // no checkout: nothing to push
  const git = async (...a) => String(await exec('git', ['-C', dir, ...a])).trim();
  // The folder lives in the worktree's own git folder, which goes with the worktree.
  const hooks = await hooksOf(dir);
  const common = realpathSync(resolve(dir, await git('rev-parse', '--git-common-dir')));
  const url = await git('remote', 'get-url', '--push', settings.remote).catch(() => null);
  rmSync(hooks, { recursive: true, force: true });
  mkdirSync(hooks, { recursive: true });
  const write = (name, body) => { writeFileSync(join(hooks, name), `#!/bin/sh\n${body}\n`); chmodSync(join(hooks, name), 0o755); };
  for (const n of OTHERS) write(n, `${theirs(n)}\n[ -x "$h" ] && exec "$h" "$@"\nexit 0`);
  writeFileSync(join(hooks, 'settings.json'), JSON.stringify({ ...settings, common, url, slug: repoSlug(url) }));
  // The repository's hook runs first (it may change what is staged or the message), then the screen reads the result.
  const node = `${quoted(process.execPath)} --no-warnings ${quoted(COMMIT)} ${quoted(join(hooks, 'settings.json'))}`;
  for (const n of ['pre-commit', 'commit-msg']) write(n, `${theirs(n)}\nif [ -x "$h" ]; then "$h" "$@" || exit 1; fi\nexec ${node} ${n} "$@"`);
  write('pre-push', `refs=$(cat)\nprintf '%s\\n' "$refs" | ${quoted(process.execPath)} --no-warnings ${quoted(HOOK)} ${quoted(join(hooks, 'settings.json'))} "$@" || exit 1\n${theirs('pre-push')}\n[ -x "$h" ] || exit 0\nprintf '%s\\n' "$refs" | "$h" "$@"`);
  writeGuards(join(hooks, 'bin'), { script: OUT, args: [join(hooks, 'settings.json')] });
  return gitEnv(hooks);
}
