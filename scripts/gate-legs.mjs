#!/usr/bin/env node
// The test legs of one gate run (.github/workflows/gate.yml, job scope), as the matrix the test job reads.
// Linux runs the suite in five shards on each Node version. The account has five macOS runners for all its repositories, and a
// pull request waited up to 31 minutes for one (2026-12-20), so a pull request runs its macOS leg only when it changes a file that
// reads the platform, the gate or the package. A push to main always runs macOS on both Node versions, so a break that only
// macOS shows is seen on main.
// Usage (the scope job, in a checkout two commits deep): EVENT=<github.event_name> node scripts/gate-legs.mjs >> "$GITHUB_OUTPUT"
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SHARDS = 5;
// The macOS leg of a pull request, in one piece, took 10 minutes while every Linux leg ended in 5 (2026-12-23), and the merge turn
// waits for it. Three of the account's five macOS runners are free for it, as one pull request has the turn at a time.
export const MAC_SHARDS = 3;
// A file that holds one of these reads the platform it runs on.
export const PLATFORM = /darwin|process\.platform|launchctl|osascript|plist/;
const ALWAYS = new Set(['.github/workflows/gate.yml', 'scripts/gate-legs.mjs', 'package.json']);
const CODE = /^(?:src|bin|adapters|tests)\//;

// Whether a pull request that changes these files runs the macOS leg. `read` gives a file's text, or null for a deleted file:
// what a deleted file read is not known, so it counts as a platform file.
export function macChanged(files, read) {
  return files.some((f) => {
    if (ALWAYS.has(f)) return true;
    if (!CODE.test(f)) return false;
    const text = read(f);
    return text == null || PLATFORM.test(text);
  });
}

// The legs as matrix rows. On a push to main macOS takes no shards: nothing waits for it, and each shard holds one of the five runners.
export function legs(event, mac) {
  const out = [];
  for (const node of [22, 24]) for (let part = 1; part <= SHARDS; part++) out.push({ os: 'ubuntu-latest', node, shard: `${part}/${SHARDS}` });
  // The macOS legs are the slowest: a pull request runs macOS on one Node version, a push to main runs both.
  if (event !== 'pull_request') for (const node of [22, 24]) out.push({ os: 'macos-latest', node, shard: '1/1' });
  else if (mac) for (let part = 1; part <= MAC_SHARDS; part++) out.push({ os: 'macos-latest', node: 24, shard: `${part}/${MAC_SHARDS}` });
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const event = process.env.EVENT ?? 'push';
  // A pull request's checkout is the merge commit, whose first parent is the base. A diff that fails counts as a platform change.
  let mac = true;
  if (event === 'pull_request') {
    try {
      const files = execFileSync('git', ['diff', '--name-only', '--no-renames', 'HEAD^1', 'HEAD'], { encoding: 'utf8' }).split('\n').filter(Boolean);
      mac = macChanged(files, (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null));
    } catch { /* mac stays true */ }
  }
  console.error(`event ${event}; macOS leg: ${event !== 'pull_request' || mac}`);
  console.log(`legs=${JSON.stringify(legs(event, mac))}`);
}
