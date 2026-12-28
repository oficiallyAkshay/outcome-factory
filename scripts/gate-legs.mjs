#!/usr/bin/env node
// The test legs of one gate run (.github/workflows/gate.yml, job scope), as the matrix the test job reads.
// Linux runs the suite in five shards on each Node version it gets. The account has five macOS runners for all its repositories, and a
// pull request waited up to 31 minutes for one (2026-12-20), so a pull request runs its macOS leg only when it changes a file that
// reads the platform, the gate or the package. A push to main always runs the whole suite on macOS, so a break that only
// macOS shows is seen on main.
// Usage (the scope job, in a checkout two commits deep): EVENT=<github.event_name> node scripts/gate-legs.mjs >> "$GITHUB_OUTPUT"
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

// A pull request that changes tests and gets no macOS legs otherwise runs those test files on macOS in one leg, so a test that only
// fails there is seen before main (the gate failed 33 times in a week on macOS alone, 2026-12-23). The leg has a limit of 5 minutes.
export const FILES_LEG_LIMIT = 5;
export const HELPER_TESTS = 20;
// The limit of each of main's macOS legs, in minutes. Main's one whole leg took 20 minutes in one test process (2026-12-26); with the shared
// files in 3 processes at once a third of the suite takes about 2.5, so main runs three legs, as a pull request does.
export const MAIN_MAC_LIMIT = 15;
const TEST_FILE = /^tests\/[^/]+\.test\.mjs$/;
const HELPER = /^tests\/.+\.(?:mjs|js)$/;

// The test files a change reaches: the test files it adds or changes, and, for a changed helper under tests/, the test files that
// import it (at most HELPER_TESTS). `exists` and `read` look at the checkout; `allTests` lists the test files in it.
export function changedTests(files, { exists, read, allTests }) {
  const out = new Set(files.filter((f) => TEST_FILE.test(f) && exists(f)));
  const helpers = files.filter((f) => !TEST_FILE.test(f) && HELPER.test(f) && exists(f));
  if (helpers.length) {
    const users = new Set();
    for (const t of allTests) {
      const text = read(t) ?? '';
      if (helpers.some((h) => text.includes(`/${h.split('/').pop()}'`) || text.includes(`/${h.split('/').pop()}"`))) users.add(t);
    }
    for (const t of [...users].sort().slice(0, HELPER_TESTS)) out.add(t);
  }
  return [...out].sort();
}

// The legs as matrix rows. A push to main runs macOS in the same three shards as a pull request, on Node 24.
export function legs(event, mac, tests = []) {
  const out = [];
  // A pull request runs Linux on Node 22 only, the oldest version the package supports; main runs both. Both on every pull request took 41% of
  // all pull request runner time (3,864 of 9,411 minutes in 9 hours, 2026-12-27), and Node 24 alone failed in 15 of 116 red Linux runs.
  for (const node of event === 'pull_request' ? [22] : [22, 24]) for (let part = 1; part <= SHARDS; part++) out.push({ os: 'ubuntu-latest', node, shard: `${part}/${SHARDS}` });
  // The macOS legs are the slowest, so each event runs one Node version there: a pull request 22, as on Linux, and a push to main 24, so
  // main sees what a pull request does not. Main ran both, 30 runner minutes for each merge: on 2026-12-24 its legs held four of the account's five runners with
  // ten more queued, and every pull request with a macOS leg waited behind them.
  if (event !== 'pull_request') for (let part = 1; part <= MAC_SHARDS; part++) out.push({ os: 'macos-latest', node: 24, shard: `${part}/${MAC_SHARDS}`, limit: MAIN_MAC_LIMIT });
  else if (mac) for (let part = 1; part <= MAC_SHARDS; part++) out.push({ os: 'macos-latest', node: 22, shard: `${part}/${MAC_SHARDS}` });
  else if (tests.length) out.push({ os: 'macos-latest', node: 22, shard: '1/1', files: tests.join(' '), limit: FILES_LEG_LIMIT });
  return out;
}

// The legs in two stages. `first` is every Linux leg, and the one short macOS leg of changed test files: it takes one runner for a minute or two,
// and started after Linux it made a pull request wait for a runner a second time (17 minutes in all on 2026-12-27). `after` is the other macOS legs: they start only when every Linux leg passed, so a pull
// request that fails on Linux takes no macOS runner (2026-12-24: 13 jobs waited for 5).
export function stages(event, mac, tests = []) {
  const rows = legs(event, mac, tests), after = (r) => r.os === 'macos-latest' && !r.files;
  return { first: rows.filter((r) => !after(r)), after: rows.filter(after) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const event = process.env.EVENT ?? 'push';
  // A pull request's checkout is the merge commit, whose first parent is the base. A diff that fails counts as a platform change.
  let mac = true;
  let tests = [];
  if (event === 'pull_request') {
    try {
      const files = execFileSync('git', ['diff', '--name-only', '--no-renames', 'HEAD^1', 'HEAD'], { encoding: 'utf8' }).split('\n').filter(Boolean);
      const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null);
      mac = macChanged(files, read);
      if (!mac) tests = changedTests(files, { exists: existsSync, read, allTests: readdirSync('tests').filter((f) => f.endsWith('.test.mjs')).map((f) => `tests/${f}`) });
    } catch { /* mac stays true */ }
  }
  console.error(`event ${event}; macOS leg: ${event !== 'pull_request' || mac}; macOS test files: ${tests.length}`);
  const { first, after } = stages(event, mac, tests);
  console.log(`legs=${JSON.stringify(first)}`);
  console.log(`mac=${JSON.stringify(after)}`);
}
