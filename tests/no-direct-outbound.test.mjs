// A module that calls `fetch` or starts a command goes through src/outbound.mjs, so a refused answer is logged where `alarms check retries`
// reads it. A file below may call directly, with the reason no timer reaches it or why it has no refusable remote answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..');
const LEAF = 'src/outbound.mjs';
const KIT = 'adapters/outbound.mjs'; // gives the leaf the command runner and the refusal test; it makes no call
const LOCAL = 'runs a local command (no remote answer to refuse)';
const JOB = 'runs inside a job step or a hook; no timer calls it';
const ALLOWED = {
  'adapters/exec.mjs': 'the process-group runner that src/outbound.mjs and adapters/outbound.mjs give it to the leaf; it reads no answer',
  'src/command-machines.mjs': 'runs the local command of a question the owner pressed on this machine: ' + LOCAL + '; no timer starts it',
  'adapters/npm.mjs': 'runs the local npm command of one setup the owner pressed: ' + LOCAL + '; no timer starts it',
  'adapters/group-track.mjs': 'tracks the process groups of a job; starts nothing remote',
  'adapters/accounts/cswap.mjs': 'the owner\'s account switch command: ' + LOCAL,
  'adapters/agent/claude-env.mjs': 'reads the local Claude login: ' + LOCAL,
  'adapters/agent/cli.mjs': 'starts the agent command of a run: ' + JOB,
  'adapters/agent/write-turn.mjs': 'asks the engine limiter for the turn of a write of the session guard: ' + JOB,
  'adapters/agent/notes.mjs': 'asks the local git whether a commit holds a file, from a job step: ' + JOB,
  'adapters/agent/out-guard.mjs': 'the git and gh a job finds on its PATH: it reads what goes out and runs the real one, from a job step: ' + JOB,
  'adapters/agent/pack.mjs': 'starts the agent pack tools: ' + JOB,
  'adapters/agent/push-guard.mjs': 'reads a branch before a push, from a job step: ' + JOB,
  'adapters/agent/railway.mjs': 'starts a cell of a run on the burst host; its calls are job steps, no timer reaches them',
  'adapters/agent/remote.mjs': 'starts a run on another machine: ' + JOB,
  'adapters/agent/worktree.mjs': 'makes the worktree of a run: ' + JOB,
  'adapters/platform/index.mjs': 'reads this machine\'s load and processes: ' + LOCAL,
  'adapters/tracker/core.mjs': 'the pool\'s key lender command (poolshark): ' + LOCAL + '; its HTTP goes through the leaf',
  'adapters/tracker/github-issues.mjs': 'reads the local gh login token: ' + LOCAL,
  'bin/of.mjs': 'the command line client of the engine\'s own API and the serve start: no timer of a pass reaches these calls',
  'src/agent-commit.mjs': 'commits in a worktree from a job step: ' + JOB,
  'src/agent-push.mjs': 'pushes from a job step: ' + JOB,
  'src/caller.mjs': 'reads the process table: ' + LOCAL,
  'src/controller.mjs': 'starts the job processes: ' + JOB,
  'src/db.mjs': 'runs gzip on a database copy: ' + LOCAL,
  'src/end-checks.mjs': 'lists the files the local git tracks in the worktree of a drawing: ' + LOCAL,
  'src/engine.mjs': 'passes the command runner to the adapters it builds and runs the version command of a job: ' + JOB,
  'src/fault-record.mjs': 'reads the local git log for a fault record: ' + LOCAL,
  'src/fault-watch.mjs': 'reads the local git for whether a release holds a fix: ' + LOCAL,
  'src/impact.mjs': 'reads the diff of a branch locally: ' + LOCAL,
  'src/integrations.mjs': 'finds the local tools: ' + LOCAL,
  'src/job-watcher.mjs': 'reads the process table: ' + LOCAL,
  'src/memory.mjs': 'reads the machine\'s memory use: ' + LOCAL,
  'src/meters.mjs': 'reads machine meters: ' + LOCAL,
  'src/open-stream.mjs': 'sets up a stream on the owner\'s order: no timer reaches it',
  'src/cdp-link.mjs': 'starts the factory\'s own headless Chrome and talks to it on 127.0.0.1: ' + LOCAL,
  'src/page-chrome.mjs': 'starts a local headless Chrome for one kept page and closes it: ' + LOCAL,
  'src/page-source.mjs': 'reads a page\'s source from the local checkout: ' + LOCAL,
  'src/phone.mjs': 'asks the local Tailscale command on a 5 minute timer: ' + LOCAL + ' (the command talks to the daemon on this machine)',
  'src/preview.mjs': 'starts the preview server and the setup of a repository, on the owner\'s request from the API: ' + LOCAL + '; no timer starts one',
  'src/proc-start.mjs': 'reads a process start time: ' + LOCAL,
  'src/proof-code-read.mjs': 'a proof\'s own shell command, run on the order of the proof; its gh and fetch calls go through the leaf',
  'src/proof-scenarios.mjs': 'calls a scratch engine on 127.0.0.1: no remote answer',
  'src/push.mjs': 'sends the phone alert when an event happens; no timer sends it, and a refused push drops its subscription',
  'src/setup.mjs': 'install and doctor, run by hand: no timer reaches them',
  'src/cookie-import.mjs': 'reads the owner\'s keychain item with the local security command: ' + LOCAL,
  'src/browser-live-check.mjs': 'starts the worker\'s local browser, a stand-in server on 127.0.0.1 and the local ps, lsof and open commands for the live check, run by hand: ' + LOCAL + '; no timer reaches it',
  'src/signed-in-browser.mjs': 'starts the local signed-in browser and reads its debugging address: ' + LOCAL,
  'src/job-browser.mjs': 'asks a job\'s own browser on 127.0.0.1 whether it still answers: ' + LOCAL,
  'src/keeper.mjs': 'reads the command line of the worker browser before it ends it, and talks to that browser only on 127.0.0.1: ' + LOCAL,
  'src/write-plant.mjs': 'the word fetch is script text of the stand-in pages it serves on 127.0.0.1, run by the worker browser; the file calls nothing itself: ' + LOCAL,
  'src/write-block.mjs': 'the word fetch is script text put into the pages of the worker browser, where it sends a beacon as a request the guard can hold; the file calls nothing itself: ' + LOCAL,
  'src/spillproof.mjs': 'runs the local Spillproof command before a repository goes public, from a job step: ' + JOB,
  'src/start-check.mjs': 'runs the owner\'s start check command before a job starts on this machine: ' + LOCAL,
  'src/steps.mjs': 'runs the commands of a step: ' + JOB,
  'src/trial-watcher.mjs': 'starts local test processes and reads the process table from a trial run by hand: ' + LOCAL + '; no timer reaches it',
  'src/trial-changes.mjs': 'calls a scratch engine on 127.0.0.1 from a trial run by hand, or once at the engine\'s start after an update: no remote answer, no timer',
  'src/trial-reader.mjs': 'lowers its own disk priority with one local ionice call in the trial process: no remote answer, no timer',
  'src/trial-window.mjs': 'calls a scratch engine on 127.0.0.1 from a trial run by hand, and the live reading of the serving engine: no remote answer',
  'src/update.mjs': 'the probe starts the new version of this engine and calls it on 127.0.0.1; the update\'s remote calls go through the leaf',
};

const walk = d => readdirSync(d).flatMap(f => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.mjs') ? [p] : []; });
const strip = t => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/(?<=\s)\/\/\s.*$/gm, '');
const direct = text => {
  const t = strip(text), found = [];
  if (/(?<![\w.$])fetch\s*\(/.test(t)) found.push('calls fetch');
  if (/(?:from|import\()\s*'node:child_process'/.test(t)) found.push('imports node:child_process');
  if (/from\s+'(?:\.\.?\/)+(?:adapters\/)?exec\.mjs'/.test(t)) found.push('imports the command runner adapters/exec.mjs');
  return found;
};

test('only src/outbound.mjs and the listed files call fetch or start a command', () => {
  const bad = [];
  for (const f of ['src', 'adapters', 'bin'].flatMap(d => walk(join(root, d))).map(p => relative(root, p)).sort()) {
    if (f === LEAF || f === KIT) continue;
    const found = direct(readFileSync(join(root, f), 'utf8'));
    if (found.length && !ALLOWED[f]) bad.push(`${f} ${found.join(' and ')}: use src/outbound.mjs, or list the file here with the reason no timer reaches it`);
  }
  assert.deepEqual(bad, []);
});

test('a listed file still makes a direct call, and every reason is a sentence', () => {
  for (const [f, why] of Object.entries(ALLOWED)) {
    assert.ok(direct(readFileSync(join(root, f), 'utf8')).length, `${f} no longer calls directly: take it off the list`);
    assert.ok(why.length > 15, f);
  }
});

test('the scan sees a direct call', () => {
  assert.deepEqual(direct("const r = await fetch(url);"), ['calls fetch']);
  assert.deepEqual(direct("import { execFile } from 'node:child_process';"), ['imports node:child_process']);
  assert.deepEqual(direct("import { exec } from '../adapters/exec.mjs';"), ['imports the command runner adapters/exec.mjs']);
  assert.deepEqual(direct("// fetch(url) in a comment\nconst f = ctx.fetch(url); const g = fetchImpl(url);"), []);
});
