#!/usr/bin/env node
// The test legs of one gate run (.github/workflows/gate.yml, job scope), as the matrix the test job reads.
// Linux runs the suite in five shards on each Node version it gets. The account has five macOS runners for all its repositories, and on
// 2026-12-28 97 of the last 100 pull requests took one: each waited about 7 minutes for it. So a pull request takes a macOS runner only when
// it changes a file that acts differently on a Mac, and then for the tests of that file only; a change to the gate or the package runs the
// whole suite there. A push to main always runs the whole suite on macOS, so a break that only macOS shows is seen on main.
// Usage (the scope job, in a checkout two commits deep): EVENT=<github.event_name> node scripts/gate-legs.mjs >> "$GITHUB_OUTPUT"
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SHARDS = 5;
// The whole suite on macOS in one piece took 10 minutes while every Linux leg ended in 5 (2026-12-23), so it runs in three.
export const MAC_SHARDS = 3;
const WHOLE = new Set(['.github/workflows/gate.yml', 'scripts/gate-legs.mjs', 'package.json']);
const CODE = /^(?:src|bin|adapters|tests)\//;
const TEST_FILE = /^tests\/[^/]+\.test\.mjs$/;

// Whether a file acts differently on a Mac: a line of its code names the platform. A comment does not count, and nor does a line that only
// asks for Windows: it does the same on Linux and macOS (src/db.mjs, the most changed of these files, sent 13 of 100 pull requests to macOS).
const WINDOWS_ONLY = /process\.platform\s*[!=]==?\s*(['"])win32\1/g;
const PLATFORM = /darwin|process\.platform|launchctl|osascript/;
export const readsPlatform = (text) => text.split('\n').some((l) => !/^\s*\/\//.test(l) && PLATFORM.test(l.replace(WINDOWS_ONLY, '')));

// The test files that name `file` in an import or a path, also through a helper under tests/. `under` lists every file under tests/.
export function testsOf(file, { under, read }) {
  const found = new Set(), seen = new Set([file]), next = [file];
  while (next.length) {
    const f = next.pop(), name = f.startsWith('tests/') ? `/${f.split('/').pop()}` : `/${f}`;
    for (const t of under) {
      if (seen.has(t) || !/\.m?js$/.test(t)) continue;
      const text = read(t) ?? '';
      if (!["'", '"', '`'].some((q) => text.includes(name + q))) continue;
      seen.add(t);
      if (TEST_FILE.test(t)) found.add(t); else next.push(t);
    }
  }
  return [...found].sort();
}

// What a pull request that changes these files runs on macOS: the whole suite, or a list of test files (empty: no macOS leg). A changed file
// counts when it acts differently on a Mac now or did before the change. The whole suite runs for the gate and the package, for such a source
// file that no test names, and for more than FILES_MAX test files. `read` and `readBase` give a file's text, or null when it is not there.
export const FILES_MAX = 20;
// The limit of the leg that runs a list of test files, in minutes.
export const FILES_LEG_LIMIT = 5;
export function macOf(files, { read, readBase, under }) {
  const tests = new Set(), all = { whole: true, tests: [] };
  if (files.some((f) => WHOLE.has(f))) return all;
  for (const f of files.filter((x) => CODE.test(x))) {
    if (![read(f), readBase(f)].some((text) => text != null && readsPlatform(text))) continue;
    if (TEST_FILE.test(f)) { if (read(f) != null) tests.add(f); continue; }
    const its = testsOf(f, { under, read });
    if (!its.length && !f.startsWith('tests/')) return all;
    for (const t of its) tests.add(t);
  }
  return tests.size > FILES_MAX ? all : { whole: false, tests: [...tests].sort() };
}

// The limit of each of main's macOS legs, in minutes. Main's one whole leg took 20 minutes in one test process (2026-12-26); with the shared
// files in 3 processes at once a third of the suite takes about 2.5, so main runs three legs, as a pull request does.
export const MAIN_MAC_LIMIT = 15;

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

// The legs in two stages. `first` is every Linux leg, and the one short macOS leg of a list of test files: it takes one runner for about a
// minute, and started after Linux it made a pull request wait for a runner a second time (17 minutes in all on 2026-12-27). `after` is the
// whole suite on macOS: it starts only when every Linux leg passed, so a pull request that fails on Linux takes no runner for it.
export function stages(event, mac, tests = []) {
  const rows = legs(event, mac, tests), after = (r) => r.os === 'macos-latest' && !r.files;
  return { first: rows.filter((r) => !after(r)), after: rows.filter(after) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const event = process.env.EVENT ?? 'push';
  // A pull request's checkout is the merge commit, whose first parent is the base. A diff that fails runs the whole suite.
  let mac = { whole: true, tests: [] };
  if (event === 'pull_request') {
    try {
      const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      const list = (text) => text.split('\0').filter(Boolean);
      const files = list(git('diff', '-z', '--name-only', '--no-renames', 'HEAD^1', 'HEAD')), before = new Set(list(git('ls-tree', '-rz', '--name-only', 'HEAD^1')));
      mac = macOf(files, {
        read: (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null),
        readBase: (f) => (before.has(f) ? git('show', `HEAD^1:${f}`) : null),
        under: list(git('ls-files', '-z', 'tests')),
      });
    } catch (e) { console.error(`the change could not be read, so the whole suite runs on macOS: ${e.message}`); }
  }
  console.error(`event ${event}; macOS: ${event !== 'pull_request' || mac.whole ? 'the whole suite' : mac.tests.join(' ') || 'none'}`);
  const { first, after } = stages(event, mac.whole, mac.tests);
  console.log(`legs=${JSON.stringify(first)}`);
  console.log(`mac=${JSON.stringify(after)}`);
}
