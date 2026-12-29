#!/usr/bin/env node
// Names the commit that broke a red main (.github/workflows/culprit.yml). The gate of main fails; a newer push may have replaced the
// runs between the last pass and the failure, so several commits stand between them. This script finds which one broke the check.
// A check is one failed leg of the test job (system, Node version, failed test names) or one failed step of the pack job. The same
// check on another commit fails when the same job, system and Node version fail with one of the same test names; when the log names
// no test (a timeout), the same job and leg failing is enough.
// The workflow runs this file from its own checkout, never from the commit under test: older commits do not hold it.
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { failedTestsIn } from '../adapters/github.mjs';
import { gateOf } from './release-scope.mjs';

export const LOOK_BACK = 100; // commits looked at for the last pass
export const MATRIX_MAX = 256; // entries of one matrix job

const LEG = /^test \(([^,()]+), (\d+), (\d+\/\d+)\)$/;
// The macOS job: test-mac (os, node, shard[, files][, limit]), the matrix keys of the gate in order; files is the one leg of a pull
// request's changed tests, limit the minutes of a leg that sets one.
const MAC_LEG = /^test-mac \((macos[^,()]*), (\d+), (\d+\/\d+)(?:, [^,()]+){0,2}\)$/;
const legOf = (name) => (MAC_LEG.exec(name) ?? LEG.exec(name))?.slice(1);
const STEPS = [[/leak-scan/, 'leak'], [/npm pack/, 'npm-pack']];

// The checks a failed gate run holds, from its jobs (the API's job list) and the log of a failed test leg.
// `unrunnable` names each failure that cannot be run again: the answer is then no answer.
export async function parseFailed(jobs, logOf) {
  const checks = [], unrunnable = [];
  const bad = (j) => ['failure', 'timed_out'].includes(String(j.conclusion));
  for (const job of jobs.filter((j) => bad(j) && j.name !== 'gate')) { // the gate job only repeats what the others say
    const leg = legOf(job.name);
    if (leg) {
      const found = failedTestsIn(await logOf(job.id));
      const tests = [...new Set(found.map((t) => t.name).filter(Boolean))];
      const files = [...new Set(found.map((t) => t.file).filter(Boolean))];
      checks.push({ job: 'test', os: leg[0], node: Number(leg[1]), shard: leg[2], tests, files });
    } else if (job.name === 'pack') {
      const step = (job.steps ?? []).find((s) => bad(s));
      const known = STEPS.find(([re]) => re.test(step?.name ?? ''));
      if (known) checks.push({ job: 'pack', os: 'ubuntu-latest', node: 22, step: known[1], tests: [], files: [] });
      else unrunnable.push(`pack step ${step?.name ?? 'unknown'}`);
    } else unrunnable.push(`job ${job.name}`);
  }
  if (!checks.length && !unrunnable.length) unrunnable.push('no failed job found');
  return { checks, unrunnable };
}

// Splits the failed jobs of one attempt by what a later attempt of the same run did: a job that passed there ran again and passed, so its
// failure did not repeat. `later` is the job lists of the attempts after this one.
export function splitRerun(jobs, later) {
  const bad = (j) => ['failure', 'timed_out'].includes(String(j.conclusion));
  const passedLater = new Set(later.flat().filter((j) => j.conclusion === 'success').map((j) => j.name));
  return { open: jobs.filter((j) => !(bad(j) && passedLater.has(j.name))), rerun: jobs.filter((j) => bad(j) && passedLater.has(j.name)) };
}

// The shard "part/count" of a sorted file list that holds `file` (the rule of scripts/test.mjs shardOf).
export function shardHolding(all, file, count) {
  return `${[...all].sort().indexOf(file) % count + 1}/${count}`;
}

const sameTest = (check, out) => !check.tests.length || failedTestsIn(out).some((t) => check.tests.includes(t.name));

// Runs one check on one checkout and says whether it fails again. `io` is { exists(path), tests() (the sorted test files), run(cmd, args, env) -> { code, out } }.
// A test file that does not exist at this commit passes there. A checkout that lacks the runner throws: it is a fault, not an answer.
export async function runCheck(check, io) {
  if (check.job === 'pack') {
    if (check.step === 'leak') {
      if (!io.exists('scripts/leak-scan.mjs')) throw new Error('this commit has no leak scan');
      return (await io.run('node', ['scripts/leak-scan.mjs'], {})).code !== 0;
    }
    return (await io.run('npm', ['pack', '--dry-run'], {})).code !== 0;
  }
  if (!io.exists('scripts/test.mjs')) throw new Error('this commit has no test runner');
  const count = Number(check.shard.split('/')[1]);
  let specs = [check.shard];
  if (check.files.length) {
    const all = io.tests();
    // A commit with the table of times splits by it, so the shard that holds a file is not told by count: run each shard.
    const held = check.files.filter((f) => all.includes(f));
    specs = held.length && io.exists('tests/shard-times.json') ? Array.from({ length: count }, (_, i) => `${i + 1}/${count}`) : [...new Set(held.map((f) => shardHolding(all, f, count)))];
  }
  for (const spec of specs) {
    const r = await io.run('node', ['scripts/test.mjs', `--shard=${spec}`], { OF_TEST_AGAIN: '1' });
    if (r.code !== 0 && sameTest(check, r.out)) return true;
  }
  return false;
}

// The commits after the newest earlier pass and before the failed one, oldest first. `commits` is newest first and starts at the failed one.
// With no pass in the look-back the range is every commit it reaches: the first one that fails again is still named, else the failed commit.
export function pickRange(commits, passed, look = LOOK_BACK) {
  const set = new Set(passed);
  for (let i = 1; i < Math.min(commits.length, look); i++) if (set.has(commits[i])) return commits.slice(1, i).reverse();
  return commits.slice(1, look).reverse();
}

// The newest commit of main that passed the gate after the failed one, or null. `main` is the commits of main, newest first; a newer green
// commit means the red is repaired (or was never main's own), so a culprit run for the failed commit has nothing left to name.
export function newerGreen(main, failed, passed) {
  const at = main.indexOf(failed), set = new Set(passed);
  if (at < 0) return null;
  if (set.has(failed)) return failed; // its own gate run passed on a rerun: the red is gone, and a rerun of the culprit run finds no failed job
  return main.slice(0, at).find((sha) => set.has(sha)) ?? null;
}

// One query for the newest commits of main and the ones up to the failed commit, each with the check results of its gate run. It replaces a
// list of runs, two lists of commits and one read for each passed commit. The rollup is the cheap field: the same results read through
// check suites pass GitHub's limit for one query at 100 commits (measured 2026-12-28).
export const HISTORY = `query($owner:String!,$name:String!,$failed:String!){repository(owner:$owner,name:$name){main:object(expression:"main"){...past} failed:object(expression:$failed){...past}}}
fragment past on Commit{history(first:${LOOK_BACK}){nodes{oid statusCheckRollup{contexts(first:100){nodes{... on CheckRun{databaseId name status conclusion}}}}}}}`;

// One side of that answer as { commits, tested }, newest first. A commit counts as tested only when its gate ran the Linux tests and passed
// them (gateOf): a gate run that skipped them (an older main commit, until 2026-12-28) is success too, but says nothing about the commit.
export function readHistory(side) {
  const nodes = side?.history?.nodes ?? [], low = (v) => (v == null ? null : String(v).toLowerCase());
  const rows = (n) => (n.statusCheckRollup?.contexts?.nodes ?? []).filter((c) => c?.name).map((c) => ({ id: c.databaseId, name: c.name, status: low(c.status), conclusion: low(c.conclusion) }));
  const gate = (n) => gateOf(rows(n));
  // `green`: the gate run passed, tests skipped or not. The count of unanswered red runs (src/culprit-count.mjs) ends its range at such a pass.
  return { commits: nodes.map((n) => n.oid), tested: nodes.filter((n) => gate(n) === 'success').map((n) => n.oid), green: nodes.filter((n) => ['success', 'skipped'].includes(gate(n))).map((n) => n.oid) };
}

// The culprit the answer may name. The search reaches back past gate passes that skipped their tests, but the count of answers accepts only a
// commit after the newest gate pass. A named commit before that is replaced by the oldest commit after it (the first one the gate accepted
// after the break), or the failed commit when none stands between. `inRange` is the commits after the pass, oldest first.
export function clampCulprit(culprit, failed, inRange) {
  if (!/^[0-9a-f]{40}$/.test(culprit) || culprit === failed || inRange.includes(culprit)) return culprit;
  return inRange[0] ?? failed;
}

export const label = (c) => [c.job, c.os, `node ${c.node}`, c.job === 'pack' ? (c.step === 'leak' ? 'leak scan' : 'npm pack') : c.tests.join('; ') || `shard ${c.shard}`].join(', ');

// The first commit in order (oldest first) that fails, or null. It asks the middle one and halves the range: 7 asks for 99 commits. Every
// commit at once took 99 machines and 295 minutes for one search (2026-12-28). A commit after the break that passes again hides the
// break before it: the answer is then the later break, which is the one the failed commit still has.
export async function firstFailing(order, fails) {
  let lo = 0, hi = order.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (await fails(order[mid])) hi = mid; else lo = mid + 1; }
  return order[lo] ?? null;
}

// The entries of the range matrix: one search for each check that failed again; none when no commit stands between.
export const rangeEntries = (order, checks) => (order.length ? checks : []).map((check, i) => ({ i, job: check.job, os: check.os, node: check.node, check: JSON.stringify(check) }));

// The earliest commit that a search named; the failed commit when none did. `results` holds one { first } for each check.
export function findCulprit({ failed, order, checks, results }) {
  const expected = rangeEntries(order, checks).length;
  if (results.length !== expected) throw new Error(`${results.length} results, ${expected} expected`);
  const named = new Set(results.map((r) => r.first));
  return order.find((sha) => named.has(sha)) ?? failed;
}

// The answer for a failed commit whose red a newer green commit of main already repaired: there is nothing left to name, and the
// answer is written all the same, so the commit does not count as unanswered.
export const repairedAnswer = (failed, green) => ({ failed, culprit: 'repaired', pull: null, check: `repaired by ${green}` });

export const answerOf = ({ failed, culprit, pull = null, checks }) => ({ failed, culprit, pull, check: checks.map(label).join(' | ') });

// The error annotation of the answer, one line (the workflow command escapes % and line ends).
export const annotation = (answer) => `::error title=broken-by::${JSON.stringify(answer).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`;

// The whole search in one place (the workflow runs the same steps as separate jobs). `again(check)` runs the check on the failed commit,
// `at(sha, check)` on another commit; both give whether it fails.
export async function investigate({ failed, checks, order, again, at }) {
  const repeated = [];
  for (const c of checks) if (await again(c)) repeated.push(c);
  if (!repeated.length) return answerOf({ failed, culprit: 'did not repeat', checks });
  const results = [];
  if (order.length) for (const c of repeated) results.push({ first: await firstFailing(order, (sha) => at(sha, c)) });
  return answerOf({ failed, culprit: findCulprit({ failed, order, checks: repeated, results }), checks: repeated });
}

// ---- the workflow's commands ----
const gh = (...a) => new Promise((ok, no) => execFile('gh', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (e, out) => (e ? no(e) : ok(out))));
const out = (k, v) => appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}\n`);
const readResults = (dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8'))) : []);
const tooMany = (n, what) => { if (n > MATRIX_MAX) throw new Error(`${n} ${what} do not fit a matrix of ${MATRIX_MAX}`); };

// Both histories, asked a second time when GitHub refuses or cuts the first answer (gh then fails).
async function histories(failed) {
  const [owner, name] = process.env.GITHUB_REPOSITORY.split('/');
  const ask = () => gh('api', 'graphql', '-f', `query=${HISTORY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `failed=${failed}`);
  const r = JSON.parse(await ask().catch(ask)).data.repository;
  return { main: readHistory(r.main), back: readHistory(r.failed) };
}

const git = (...a) => new Promise((ok, no) => execFile('git', a, { maxBuffer: 64 * 1024 * 1024 }, (e) => (e ? no(e) : ok())));
const save = (file, result) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, JSON.stringify(result)); };
// The checkout in the current folder, as runCheck reads it.
const here = {
  exists: (p) => existsSync(p),
  tests: () => readdirSync('tests').filter((f) => f.endsWith('.test.mjs')).map((f) => `tests/${f}`).sort(),
  run: (cmd, args, env) => new Promise((ok) => {
    const chunks = [];
    const c = execFile(cmd, args, { env: { ...process.env, ...env }, maxBuffer: 256 * 1024 * 1024 }, () => {});
    c.stdout.on('data', (d) => { process.stdout.write(d); chunks.push(Buffer.from(d)); }); // data is a string unless encoding is unset: Buffer.from takes both
    c.stderr.on('data', (d) => { process.stderr.write(d); chunks.push(Buffer.from(d)); });
    c.on('close', (code) => ok({ code: code ?? 1, out: Buffer.concat(chunks).toString('utf8') }));
  }),
};

const commands = {
  // plan: the failed checks and the commits between the last pass and the failed commit. Env: FAILED_SHA, RUN_ID, RUN_ATTEMPT.
  async plan() {
    const repo = process.env.GITHUB_REPOSITORY, failed = process.env.FAILED_SHA;
    const { main, back } = await histories(failed);
    const green = newerGreen(main.commits, failed, main.tested);
    if (green) { // stale: no job after plan runs, as each waits for a result of `again`
      console.log(`the red of ${failed} is repaired on main: ${green} passed the gate after it`);
      out('checks', []); out('order', []); out('again', []); out('green', green);
      return;
    }
    // The attempt whose end started this workflow, not the latest one: the engine's rerun has replaced its failed jobs by then.
    const run = `repos/${repo}/actions/runs/${process.env.RUN_ID}`, attempt = Number(process.env.RUN_ATTEMPT || 1);
    const jobsOf = async (n) => JSON.parse(await gh('api', `${run}/attempts/${n}/jobs?per_page=100`, '--jq', '.jobs'));
    const latest = Number(await gh('api', run, '--jq', '.run_attempt')) || attempt;
    const later = [];
    for (let n = attempt + 1; n <= latest; n++) later.push(await jobsOf(n));
    const { open, rerun } = splitRerun(await jobsOf(attempt), later);
    const logOf = (id) => gh('api', `repos/${repo}/actions/jobs/${id}/logs`).catch(() => '');
    const { checks, unrunnable } = await parseFailed(open, logOf);
    if (rerun.length && unrunnable.length === 1 && unrunnable[0] === 'no failed job found') { // every failed leg passed on a later attempt
      console.log(`the failure of ${failed} did not repeat: a later attempt of the run passed ${rerun.map((j) => j.name).join(', ')}`);
      out('checks', (await parseFailed(rerun, logOf)).checks); out('order', []); out('again', []); out('green', '');
      return;
    }
    if (unrunnable.length) { // no answer to find, but the run still ends well: the answer says so
      console.log(`a failure that cannot be run again: ${unrunnable.join(', ')}`);
      out('checks', []); out('order', []); out('again', []); out('green', ''); out('unrunnable', unrunnable.join(', '));
      return;
    }
    if (back.commits[0] !== failed) throw new Error('the commit list does not start at the failed commit');
    const order = pickRange(back.commits, back.tested);
    tooMany(checks.length, 'checks');
    out('checks', checks);
    out('order', order);
    out('inrange', pickRange(back.commits, back.green));
    out('again', checks.map((c, i) => ({ i, job: c.job, os: c.os, node: c.node, sha: failed, check: JSON.stringify(c) })));
  },
  // exec <result file>: runs one check in the current folder (the checkout under test). Env: CHECK, SHA, ENTRY.
  async exec(file) {
    const check = JSON.parse(process.env.CHECK), reproduced = await runCheck(check, here);
    save(file, { i: Number(process.env.ENTRY), sha: process.env.SHA, reproduced });
    console.log(`${label(check)} at ${process.env.SHA}: ${reproduced ? 'fails' : 'passes'}`);
  },
  // range <result file>: the first commit of ORDER where one check fails, in the current folder, a checkout with those commits. All asks
  // run on this one machine, so only the first waits for a runner. A pass is asked twice: a test that fails only at times would else
  // send the search past the break. Env: CHECK, ORDER, ENTRY.
  async range(file) {
    const check = JSON.parse(process.env.CHECK);
    const first = await firstFailing(JSON.parse(process.env.ORDER), async (sha) => {
      await git('checkout', '--quiet', '--force', '--detach', sha);
      await git('clean', '-ffdxq'); // what the last commit's run left
      const fails = await runCheck(check, here) || await runCheck(check, here);
      console.log(`${label(check)} at ${sha}: ${fails ? 'fails' : 'passes'}`);
      return fails;
    });
    save(file, { i: Number(process.env.ENTRY), first });
  },
  // decide <again folder>: which checks failed again, and the range matrix for them. Env: CHECKS, ORDER.
  async decide(dir) {
    const checks = JSON.parse(process.env.CHECKS), order = JSON.parse(process.env.ORDER);
    const results = readResults(dir);
    if (results.length !== checks.length) throw new Error(`${results.length} results of ${checks.length} checks`);
    const repeated = checks.filter((_, i) => results.find((r) => r.i === i)?.reproduced);
    out('repeated', repeated);
    out('range', rangeEntries(order, repeated));
  },
  // answer <again folder> <range folder>: writes the annotation and the summary. Env: FAILED_SHA, CHECKS, ORDER, REPEATED; REPAIRED_BY alone for a stale plan.
  async answer(againDir, rangeDir) {
    if (process.env.UNRUNNABLE) { // a failure no check can run again: no culprit to look for
      const answer = { failed: process.env.FAILED_SHA, culprit: 'cannot run again', pull: null, check: process.env.UNRUNNABLE };
      console.log(annotation(answer));
      return;
    }
    if (process.env.REPAIRED_BY) { // a stale plan: no check ran, and the answer says the red is repaired
      const answer = repairedAnswer(process.env.FAILED_SHA, process.env.REPAIRED_BY);
      console.log(annotation(answer));
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### broken-by\n\n\`${JSON.stringify(answer)}\`\n`);
      return;
    }
    const failed = process.env.FAILED_SHA, checks = JSON.parse(process.env.CHECKS), order = JSON.parse(process.env.ORDER || '[]'), repeated = JSON.parse(process.env.REPEATED || '[]');
    const found = repeated.length ? findCulprit({ failed, order, checks: repeated, results: readResults(rangeDir) }) : 'did not repeat';
    const culprit = clampCulprit(found, failed, JSON.parse(process.env.INRANGE || '[]'));
    const sha = /^[0-9a-f]{40}$/.test(culprit) ? culprit : failed;
    let pull = null;
    try { pull = JSON.parse(await gh('api', `repos/${process.env.GITHUB_REPOSITORY}/commits/${sha}/pulls`, '--jq', '.[0].number // null')) ?? null; } catch { /* no pull request found */ }
    const answer = answerOf({ failed, culprit, pull, checks: repeated.length ? repeated : checks });
    console.log(annotation(answer));
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### broken-by\n\n\`${JSON.stringify(answer)}\`\n`);
  },
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...args] = process.argv.slice(2);
  if (!commands[cmd]) { console.error('usage: culprit.mjs plan | exec <file> | range <file> | decide <dir> | answer <again dir> <range dir>'); process.exit(2); }
  commands[cmd](...args).catch((e) => { console.error(`::error title=culprit::${String(e.message).replace(/[\r\n%]/g, ' ')}`); process.exit(1); });
}
