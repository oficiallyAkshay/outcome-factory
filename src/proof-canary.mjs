// `outcome-factory proof canary --repo <owner/name>`: proves that each thing a proof waits for really wakes it. A scratch engine (its
// own store in a temporary folder, a stub agent, no live data) runs the real controller and the real GitHub poll while the command
// merges a pull request, lets CI run and publishes a release in a throwaway private repository. Each proof must get exactly one
// reading within `limit` of its event, or of its work stream turning on.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec } from '../adapters/exec.mjs';
import { scratch } from './proof-scenarios.mjs';
import { githubPoll } from './github-poll.mjs';

const WORKFLOW = '.github/workflows/canary.yml';
const YAML = 'name: canary\non:\n  push:\n    branches: [main]\njobs:\n  canary:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n';
export const EVERY_MS = 10_000, LIMIT_MS = 60_000;

const pause = ms => new Promise(ok => setTimeout(ok, ms));

// Each wake type: the line's key and its trigger.
const event = (name, more) => ({ type: 'event', event: name, ...more });
export const WAKES = [
  ['clock', { type: 'clock', every: 1, unit: 'minutes' }], ['ticket', event('ticket-done')], ['run', event('run-ended')], ['report', event('report-landed')],
  ['merge', event('pr-merged')], ['ci', event('ci-finished')], ['release', event('release-published')], ['chain', event('proof-met', { line: 'ticket' })],
];

// The GitHub side of the canary, through `gh`: a merged pull request (which starts the CI run) and a release.
export function canaryRepo(repo, { run = exec, now = () => Date.now(), sleep = pause } = {}) {
  const gh = async (...a) => JSON.parse((await run('gh', ['api', ...a], { timeout: 60_000 })) || 'null');
  const at = `repos/${repo}`;
  const put = (path, text, branch) => gh('-X', 'PUT', `${at}/contents/${path}`, '-f', `message=canary ${path}`, '-f', `content=${Buffer.from(text).toString('base64')}`, '-f', `branch=${branch}`);
  return {
    async ready() {
      const info = await gh(at);
      if (!info.private) throw new Error(`${repo} is public: the canary writes only to a private throwaway repository`);
      try { await gh(`${at}/contents/${WORKFLOW}`); }
      catch (e) {
        if (!/404|not found/i.test(String(e.message))) throw e;
        await put(WORKFLOW, YAML, info.default_branch);
        await sleep(90_000); // the run this push starts is over and old before the canary starts to count
      }
      return info.default_branch;
    },
    async merge(ticket, base) {
      const branch = `of/${ticket}`, stamp = now();
      const head = (await gh(`${at}/git/ref/heads/${base}`)).object.sha;
      try { await gh('-X', 'DELETE', `${at}/git/refs/heads/${branch}`); } catch { /* none left over */ }
      await gh(`${at}/git/refs`, '-f', `ref=refs/heads/${branch}`, '-f', `sha=${head}`);
      await put(`canary/${stamp}.txt`, `${stamp}\n`, branch);
      const pr = await gh(`${at}/pulls`, '-f', `title=canary ${stamp}`, '-f', `head=${branch}`, '-f', `base=${base}`);
      await gh('-X', 'PUT', `${at}/pulls/${pr.number}/merge`);
      return pr.number;
    },
    release: () => gh(`${at}/releases`, '-f', `tag_name=canary-${now()}`),
  };
}

export async function runCanary(repo, { github = canaryRepo(repo), poll = githubPoll, every = EVERY_MS, limit = LIMIT_MS, patience = 6, log = () => {}, sleep = pause } = {}) {
  const base = await github.ready();
  const dir = mkdtempSync(join(tmpdir(), 'of-canary-'));
  const clock = { get now() { return Date.now(); } };
  const reads = new Map(WAKES.map(([k]) => [k, []]));
  const lines = WAKES.map(([k]) => `The ${k} canary is read [${k}]`);
  const source = { type: 'web-page', url: `https://github.com/${repo}`, read: 'the canary' };
  const proofs = Object.fromEntries(WAKES.map(([, trigger], i) => [i + 1, { target: { comparison: '>=', number: 1, unit: 'count' }, window: null, trigger,
    source: trigger.event === 'ci-finished' ? { type: 'ci-check', repo, workflow: 'canary', branch: base } : source, readOn: 'anywhere' }]));
  // The stub agent reads a value that never meets the target, except the ticket line's, which the chained line waits on.
  const read = (a, n, line) => { const key = WAKES[line - 1][0]; reads.get(key).push(Date.now()); return { value: key === 'ticket' ? 1 : 0 }; };
  let w = null, p = null;
  const start = (slots, seed = false) => {
    w?.db.close();
    const why = a => a.outputs.count.red.map(r => ({ line: r.line, pick: 'not-yet', reason: 'the canary never meets its target' }));
    w = scratch({ ids: ['CANARY'], lines, proofs, read, why, slots, seed, clock, file: join(dir, 'work.db') });
    p = poll(w.db);
  };
  const step = async () => { await p.pass(); await w.pass(); };
  const until = async (done, ms) => { const end = Date.now() + ms; while (!done()) { if (Date.now() > end) return false; await sleep(every); await step(); } return true; };
  const stamp = (name, payload, ticket = 'CANARY-s1') => w.db.addEvent({ key: `canary:${name}:${Date.now()}`, source: 'engine', type: name, ticket, payload }, { handled: true });
  const results = [], one = (name, key, since, from = 0) => {
    const got = reads.get(key).slice(from);
    results.push({ name, ok: got.length === 1 && got[0] - since <= limit, readings: got.length, seconds: got.length ? Math.round((got[0] - since) / 1000) : null });
  };
  try {
    start(2, true);
    await step();
    const armed = Date.now();
    const pr = await github.merge('CANARY-s1', base);
    const merged = Date.now();
    await github.release();
    const released = Date.now();
    log(`merged pull request ${pr} and published a release`);
    stamp('ticket.upsert', { intent: 'closed' });
    w.db.startRun({ id: 'CANARY-s1#1', ticket: 'CANARY-s1', job: 'build' }); w.db.moveRun('CANARY-s1#1', ['running'], 'done');
    stamp('report.landed', {}, 'CANARY');
    const caused = Date.now();
    await until(() => [...reads.values()].every(x => x.length), limit * patience);
    await sleep(every); await step(); // a second reading of the same event would show here
    one('pull request merged', 'merge', merged);
    one('CI finished (counted from the merge)', 'ci', merged);
    one('release published', 'release', released);
    one('ticket done', 'ticket', caused);
    one('run ended', 'run', caused);
    one('report landed', 'report', caused);
    one('proof met', 'chain', reads.get('ticket')[0] ?? caused);
    const first = reads.get('clock')[0];
    results.push({ name: 'clock every minute', ok: !!first && first - armed <= 60_000 + limit, readings: reads.get('clock').length, seconds: first ? Math.round((first - armed) / 1000) : null });

    // Stream off: the event is kept and read once when the stream turns on. The new engine is also the restart between event and check.
    let from = reads.get('release').length;
    start(0);
    await github.release();
    await until(() => w.db.checkIns('CANARY', 7).some(c => c.skipped), limit * patience);
    start(2);
    let on = Date.now();
    await step();
    await until(() => reads.get('release').length > from, limit);
    await sleep(every); await step();
    one('release while the stream was off, after an engine restart', 'release', on, from);
    // A duplicate: every list is read again whole, and nothing is read twice.
    from = reads.get('release').length;
    for (const k of w.db.kvKeys('ghpoll:').filter(k => k !== 'ghpoll:repos')) w.db.kvDelete(k);
    await step(); await sleep(every); await step();
    results.push({ name: 'duplicate events', ok: reads.get('release').length === from, readings: reads.get('release').length - from, seconds: null });
  } finally {
    try { w?.db.close(); } catch { /* closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
  return results;
}

export const canaryLines = results => [...results.map(r => `${r.ok ? 'pass' : 'fail'}\t${r.name}\t${r.readings} reading${r.readings === 1 ? '' : 's'}${r.seconds == null ? '' : `\t${r.seconds} s`}`),
  results.length && results.every(r => r.ok) ? 'yes' : 'no'];
