// `outcome-factory proof canary --repo <owner/name>`: proves that each thing a proof waits for really wakes it. A scratch engine (its
// own store in a temporary folder, a stub agent, no live data) runs the real controller and the real GitHub poll while the command
// merges a pull request, lets CI run and publishes a release in a throwaway private repository. Each proof must get exactly one
// reading within `limit` of its event, or of its work stream turning on.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { run as outboundRun } from '../adapters/outbound.mjs';
import { scratch } from './proof-scenarios.mjs';
import { ENGINE_MACHINE } from './proof-typed.mjs';
import { githubPoll } from './github-poll.mjs';

const WORKFLOW = '.github/workflows/canary.yml';
const YAML = 'name: canary\non:\n  push:\n    branches: [main]\njobs:\n  canary:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n';
export const EVERY_MS = 10_000, LIMIT_MS = 60_000;

// Each wake type: the line's key and its trigger.
const event = (name, more) => ({ type: 'event', event: name, ...more });
export const WAKES = [
  ['clock', { type: 'clock', every: 1, unit: 'minutes' }], ['ticket', event('ticket-done')], ['run', event('run-ended')], ['report', event('report-landed')],
  ['merge', event('pr-merged')], ['ci', event('ci-finished')], ['release', event('release-published')], ['chain', event('proof-met', { line: 'ticket' })],
];

// The GitHub side of the canary, through `gh`: a merged pull request (which starts the CI run) and a release.
export function canaryRepo(repo, { run = (c, a, o) => outboundRun({ call: 'canary', target: repo }, c, a, o), now = () => Date.now(), sleep = pause } = {}) {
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
      // GitHub answers 405 or 409 ("Base branch was modified") when the base moved just before: try the merge again.
      for (let n = 1; ; n++) {
        try { await gh('-X', 'PUT', `${at}/pulls/${pr.number}/merge`); break; }
        catch (e) { if (n >= 5 || !/\b(405|409)\b/.test(String(e.message))) throw e; await sleep(2_000); }
      }
      return pr.number;
    },
    release: () => gh(`${at}/releases`, '-f', `tag_name=canary-${now()}`),
    // When the pull request of `ticket`'s branch merged, or null.
    async mergedAt(ticket) {
      const prs = await gh(`${at}/pulls?state=closed&head=${repo.split('/')[0]}:of/${ticket}`);
      const t = prs?.find(p => p.merged_at)?.merged_at;
      return t ? Date.parse(t) : null;
    },
  };
}

// The CI proof is a ci-check, so a finished check wakes it (src/proof-schedule.mjs); code reads it by its selector, never a session.
// A judged canary proof names evidence that is new on every read, so its fingerprint changes and the wake under test reads it (src/proof-print.mjs).
const FRESH = [{ type: 'command', command: 'od -An -N8 -tx1 /dev/urandom', read: 'a new value on every read', select: 'number' }];
const ciSource = (repo, branch) => ({ type: 'ci-check', repo, workflow: 'canary.yml', branch, select: 'field:workflow_runs.0.conclusion=success' });

export async function runCanary(repo, { github = canaryRepo(repo), poll = githubPoll, every = EVERY_MS, limit = LIMIT_MS, patience = 6, log = () => {}, sleep = pause } = {}) {
  const base = await github.ready();
  const dir = mkdtempSync(join(tmpdir(), 'of-canary-'));
  const clock = { get now() { return Date.now(); } };
  const reads = new Map(WAKES.map(([k]) => [k, []]));
  const lines = WAKES.map(([k]) => `The ${k} canary is read [${k}]`);
  const source = { type: 'judged-text', text: `https://github.com/${repo}`, question: 'Did the canary run?', evidence: FRESH };
  const proofs = Object.fromEntries(WAKES.map(([, trigger], i) => [i + 1, { target: trigger.event === 'ci-finished' ? { comparison: '>=', number: 1, unit: 'count' } : 'yes', window: null, trigger,
    source: trigger.event === 'ci-finished' ? ciSource(repo, base) : source, readOn: trigger.event === 'ci-finished' ? 'anywhere' : ENGINE_MACHINE }]));
  // The stub agent reads a value that never meets the target, except the ticket line's, which the chained line waits on.
  const read = (a, n, line) => { const key = WAKES[line - 1][0]; reads.get(key).push(Date.now()); return { value: key === 'ticket' ? 1 : 0 }; };
  let w = null, p = null;
  const start = (slots, seed = false) => {
    w?.db.close();
    const why = a => a.outputs.count.red.map(r => ({ line: r.line, pick: 'not-yet', reason: 'the canary never meets its target' }));
    w = scratch({ ids: ['CANARY'], lines, proofs, read, why, slots, seed, clock, file: join(dir, 'work.db'),
      proofRead: { slug: n => n, gh: async () => { reads.get('ci').push(Date.now()); return '{"workflow_runs":[{"conclusion":"failure"}]}'; } } });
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

// The live canary (`--live`): the same wake types on the serving engine, one test outcome in a work stream, read by its real agent.
// One real build ticket in the throwaway repository ends a run, closes a ticket, merges a pull request and runs CI. api(method, path,
// body) calls the serving engine (it finds the engine again after a restart). Each delay runs from the source event's own time (the
// release's and merge's times on GitHub, the run's end) to when the engine stored the reading: a check-in's `made` is the time of the
// data it read, so the event's own time. The test outcome goes to Backlog on every exit, a failed one too.
export const LIVE_LIMIT_MS = 120_000, DONE_MS = 5 * 60_000;
// The body of the live canary's POST /api/goals. Each line has a typed proof; the off line's proof is set later, during the stream-off
// check, so it carries the short reason the filing rule asks for.
export function liveGoal(repo, repoName, stream, base, stamp) {
  const names = [...WAKES.map(([k]) => k), 'off'];
  const source = { type: 'judged-text', text: `releases of ${repo}`, question: 'How many releases are published?', evidence: FRESH };
  const proofOf = trigger => ({ target: trigger.event === 'ci-finished' ? { comparison: '>=', number: 0, unit: 'count' } : 'yes', window: null, trigger,
    source: trigger.event === 'ci-finished' ? ciSource(repo, base) : source, readOn: trigger.event === 'ci-finished' ? 'anywhere' : ENGINE_MACHINE,
    ...(trigger.event === 'ci-finished' ? {} : { measure: 'the test repository has a published release, read from the releases page and the fresh evidence' }) });
  const lineOf = k => names.indexOf(k) + 1;
  const goal = { key: `canary:${stamp}`, repo: repoName, stream,
    text: `Parent: proof canary ${new Date(stamp).toISOString().slice(0, 16)}\n\n## Done when\n${names.map(k => `- The ${k} canary is read [${k}]`).join('\n')}`,
    proofs: WAKES.map(([k, trigger]) => ({ line: lineOf(k), proof: proofOf(trigger) })),
    reasons: [{ line: lineOf('off'), reason: 'The check turns the work stream off and gets its proof by a later write, so the proof stays unread when the outcome is filed.' }] };
  return { names, goal, proofOf, lineOf };
}
export async function runLiveCanary(repo, { api, repoName, stream = 'OF-System', github = canaryRepo(repo), every = 10_000, limit = LIVE_LIMIT_MS, patience = 45 * 60_000, now = () => Date.now(), log = () => {}, sleep = pause, restart = true } = {}) {
  const base = await github.ready();
  // A stream that is off builds nothing and skips every check: say so before anything is filed.
  const lane = (await api('GET', '/api/lanes')).lanes?.find(l => l.id === stream);
  if (lane?.mode !== 'live') throw new Error(`work stream ${stream} is ${lane ? 'off' : 'not there'}: turn it on, or name another with --stream`);
  const stamp = now();
  const { names, goal, proofOf, lineOf } = liveGoal(repo, repoName, stream, base, stamp);
  const made = await api('POST', '/api/goals', goal);
  const id = made.id, armed = now();
  log(`canary outcome ${id}`);
  try { return await liveChecks(); }
  // The test outcome goes to the tracker's Backlog, so nothing is built or reviewed under it again.
  finally { await api('PUT', `/api/tickets/${id}/sign`, { signed: true }).catch(e => log(`the canary outcome ${id} is still open: ${e.message}`)); }
  async function liveChecks() {
    const checkIns = async k => (await api('GET', `/api/tickets/${id}/lines/${lineOf(k)}/proof`)).checkIns ?? [];
    const readings = async k => (await checkIns(k)).filter(c => !c.skipped);
    const until = async (done, ms) => { const end = now() + ms; while (!(await done())) { if (now() > end) return false; await sleep(every); } return true; };

    const note = { key: `canary:${stamp}`, text: 'Canary report: posted.' };
    await api('POST', `/api/tickets/${id}/notes`, note);
    const noted = now();
    await api('POST', `/api/tickets/${id}/notes`, note); // the same event twice
    const released = eventTime(await github.release(), 'published_at', now);
    const filed = await api('POST', '/api/filing', { key: `canary-build:${stamp}`, into: id, tickets: [{ key: 'build', title: `Add canary/${stamp}.txt`, repo: repoName, line: lineOf('ticket'),
      body: `Add the file canary/${stamp}.txt holding the number ${stamp}. Change nothing else.`, done: [`canary/${stamp}.txt is on the main branch.`] }] });
    const child = filed.receipt?.rows?.find(r => r.row === 'ticket' && r.id)?.id;
    if (!child) throw new Error(`the build ticket was not filed: ${JSON.stringify(filed.faults ?? filed)}`);
    log(`build ticket ${child}`);
    const wanted = WAKES.map(([k]) => k);
    await until(async () => (await Promise.all(wanted.map(readings))).every(x => x.length), patience);
    await sleep(every);

    const merged = await github.mergedAt(child);
    const ran = Math.max(0, ...((await api('GET', `/api/tickets/${child}`)).runs ?? []).filter(r => r.state === 'done').map(r => r.ended)) || null;
    // A build ticket that has not ended a run and merged its pull request yet (it waits behind other work) gave the checks no event to
    // time: that is a canary not finished, not a failed wake. It is tried again later (see canaryAfterUpdate).
    if (!merged || !ran) return [{ name: 'build ticket finished', ok: false, skipped: true, pending: true, readings: 0, seconds: null }];
    const results = [], at = c => c.got ?? c.made;
    const doneCheck = async (ticket, since) => {
      const written = async () => { const t = await api('GET', `/api/tickets/${ticket}`); return t?.stage === 'done' ? (t.entries ?? []).filter(e => e.kind === 'status' && /^done$/i.test(String(e.body?.status ?? ''))).map(e => e.at).find(Boolean) ?? null : null; };
      const end = now() + DONE_MS;
      let at = await written();
      while (at == null && now() < end) { await sleep(every); at = await written(); }
      const after = at == null ? null : Math.max(0, at - since);
      return { name: 'ticket Done written by the engine after the merge', ok: after != null && after <= DONE_MS, readings: at == null ? 0 : 1, seconds: after == null ? null : Math.round(after / 1000) };
    };
    // One reading for the event: a later reading of a line that is still unmet (its own clock, a check again after a fix) is no second reading of it.
    const one = async (name, k, since) => {
      const all = await readings(k), got = all.filter(c => at(c) - at(all[0]) <= limit), after = got.length && since ? Math.max(0, at(got[0]) - since) : null;
      results.push({ name, ok: got.length === 1 && after != null && after <= limit, readings: got.length, seconds: after == null ? null : Math.round(after / 1000) });
    };
    // A clock line falls due again every minute: its first reading counts, as in the scratch canary.
    const clock = async () => {
      const got = await readings('clock'), after = got.length ? Math.max(0, at(got[0]) - (armed + 60_000)) : null;
      results.push({ name: 'clock every minute', ok: after != null && after <= limit, readings: got.length, seconds: after == null ? null : Math.round(after / 1000) });
    };
    await clock();
    // The engine's own Done: the build ticket's pull request names no ticket (src/steps.mjs), so the engine finds the ticket by its record
    // and writes Done itself, and the tracker reads Done within 5 minutes of the merge. A broken lookup leaves it open and this fails.
    results.push(await doneCheck(child, merged));
    await one('ticket done', 'ticket', ran);
    await one('run ended', 'run', ran);
    await one('report landed (posted twice)', 'report', noted);
    await one('pull request merged', 'merge', merged);
    await one('CI finished (counted from the merge)', 'ci', merged);
    await one('release published', 'release', released);
    const done = (await readings('ticket'))[0];
    await one('proof met', 'chain', done && (done.got ?? done.made));

    // Stream off, with a restart between the event and its check. A stream with other work running is left alone.
    const busy = ((await api('GET', '/api/runs?limit=200')) ?? []).filter(r => r.state === 'running' && r.lane === stream && r.ticket !== id);
    if (busy.length) results.push({ name: 'stream off then on, with a restart', ok: false, skipped: true, readings: 0, seconds: null });
    else {
      await api('PUT', `/api/tickets/${id}/lines/${lineOf('off')}/proof`, { by: 'owner', proof: proofOf(event('release-published')) });
      await sleep(every * 2); // the scheduler first sees the proof
      await api('POST', `/api/lanes/${stream}`, { mode: 'off' });
      let on = null;
      try {
        await github.release();
        await until(async () => (await checkIns('off')).some(c => c.skipped), limit);
        if (restart) { await api('POST', '/api/engine/restart', {}); await sleep(every * 2); }
      } finally {
        await until(() => api('POST', `/api/lanes/${stream}`, { mode: 'live' }).then(() => true, () => false), limit * 3);
        on = now();
      }
      await until(async () => (await readings('off')).length, limit);
      await sleep(every);
      await one(`release while the stream was off${restart ? ', after an engine restart' : ''}`, 'off', on);
    }
    return results;
  }
}
// The time GitHub gives `field` of a record it returned, else now.
const eventTime = (record, field, now) => Date.parse(record?.[field] ?? '') || now();

// The canary once after each engine update ("proofCanary" in the config): no restart, its outcome parked, an alarm names what
// failed. A stream that is off is recorded as a skip and tried again (see canaryWatch), because the version stays unset.
export const VERSION_KEY = 'proofcanary:version', TRIES_KEY = 'proofcanary:tries:', FIRST_KEY = 'proofcanary:first', OVERDUE_MS = 60 * 60_000;
const record = (db, now, version, ok, error, results = []) => db.kv(LAST, JSON.stringify({ version, at: new Date(now()).toISOString(), ok, error, results }));
// A skip: the last record names the version and the reason, never a pass.
export const canarySkip = (db, version, reason, now = () => Date.now()) => record(db, now, version, false, `The proof canary was skipped on ${version}: ${reason}.`, [{ name: 'canary', result: 'skip', readings: 0, seconds: null }]);

export async function canaryAfterUpdate(db, { repo, stream = 'OF-System' }, version, { api, repoName, run = runLiveCanary, log = () => {}, now = () => Date.now() }) {
  if (db.kv(VERSION_KEY) === version) return null;
  const lane = (await api('GET', '/api/lanes')).lanes?.find(l => l.id === stream);
  if (lane?.mode !== 'live') { canarySkip(db, version, `work stream ${stream} is ${lane ? 'off' : 'not there'}; it is tried again when the stream is live`, now); return 'skipped'; }
  // Once for each version, also when it fails. A run that threw before it read anything (a lost connection) is tried again, up to 3 times.
  const tries = Number(db.kv(TRIES_KEY + version) ?? 0) + 1;
  db.kv(TRIES_KEY + version, String(tries));
  const settle = () => db.kv(VERSION_KEY, version);
  let text = null, results = [], threw = false;
  try {
    results = await run(repo, { api, repoName, stream, log, restart: false });
    const bad = results.filter(r => !r.ok && !r.skipped);
    if (results.some(r => r.pending)) threw = true; // the build had not finished: tried again, up to 3 times, with no alarm
    if (bad.length) text = `The proof canary failed after the update to ${version}: ${bad.map(r => `${r.name} (${r.readings ?? 0} reading${r.readings === 1 ? '' : 's'}${r.seconds == null ? '' : `, ${r.seconds} s`})`).join(', ')}.`;
  } catch (e) { text = `The proof canary did not run after the update to ${version}: ${String(e.message ?? e).slice(0, 200)}`; threw = true; }
  if (!threw || tries >= 3) settle();
  // The last run, a pass too: silence is then a canary that never ran.
  record(db, now, version, !text, text, results.map(r => ({ name: r.name, result: r.skipped ? 'skip' : r.ok ? 'pass' : 'fail', readings: r.readings ?? 0, seconds: r.seconds ?? null })));
  db.clearAlarm('proof-canary');
  if (text) db.alarm({ key: 'proof-canary', text });
  return text;
}

// The first start of a version, kept in the store beside proofcanary:version: a restart does not reset the overdue hour.
function firstStart(db, version, startedAt) {
  try { const f = JSON.parse(db.kv(FIRST_KEY) ?? 'null'); if (f?.version === version && Number.isFinite(f.at)) return f.at; } catch { /* unreadable: count from this start */ }
  db.kv(FIRST_KEY, JSON.stringify({ version, at: startedAt }));
  return startedAt;
}

// An hour after the first start of the running version with no pass recorded for it: the proof-canary alarm, once (a failure already raised it).
export function canaryOverdue(db, version, startedAt, now = () => Date.now()) {
  if (now() - firstStart(db, version, startedAt) < OVERDUE_MS) return false;
  const last = lastCanary(db);
  if (last?.version === version && last.ok) return false;
  if (db.alarmed('proof-canary').count > 0) return true;
  db.alarm({ key: 'proof-canary', text: `The proof canary has not passed on ${version} an hour after start${last?.version === version ? `: ${last.error ?? 'the last run failed'}` : ' (no run on this version)'}` });
  return true;
}

// The serving engine's watch: the first try a minute after start, then every `every` ms until the canary has run on this version,
// and the overdue check each time. `target` null, or a repository missing from adapters.repos, is recorded as a skip at once.
export function canaryWatch(db, target, version, { api, log = () => {}, delay = 60_000, every = 5 * 60_000, now = () => Date.now(), run, timers = { setTimeout, clearTimeout } } = {}) {
  const startedAt = now();
  let busy = false, timer = null, stopped = false, skipped = false;
  const reason = !target ? 'no repository in adapters.repos is marked "canary": true, and the config has no proofCanary' : !target.name ? `${target.canary.repo} is not in adapters.repos` : null;
  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      if (reason) {
        if (!skipped) {
          canarySkip(db, version, reason, now);
          // A canary that cannot run is off, not late: say so at once, with the fix.
          db.alarm({ key: 'proof-canary', text: `The proof canary is off on ${version}: ${reason}. Name a repository with: outcome-factory proof canary --use <repository>`, class: 'owner', cause: 'off' });
        }
        skipped = true;
      }
      else await canaryAfterUpdate(db, target.canary, version, { api, repoName: target.name, log, now, ...(run && { run }) });
    } catch (e) { log(`proof canary: ${e.message}`); }
    busy = false;
    try { canaryOverdue(db, version, startedAt, now); } catch (e) { log(`proof canary: ${e.message}`); }
    if (!stopped) { timer = timers.setTimeout(tick, every); timer?.unref?.(); } // the overdue check keeps running after the canary has
  };
  timer = timers.setTimeout(tick, delay); timer?.unref?.();
  return { stop: () => { stopped = true; timers.clearTimeout(timer); }, tick };
}

export const LAST = 'proofcanary:last';
export const lastCanary = db => { try { return JSON.parse(db.kv(LAST) ?? 'null'); } catch { return null; } };

export const canaryLines = results => [...results.map(r => `${r.skipped ? 'skip' : r.ok ? 'pass' : 'fail'}\t${r.name}\t${r.readings} reading${r.readings === 1 ? '' : 's'}${r.seconds == null ? '' : `\t${r.seconds} s`}`),
  results.length && results.every(r => r.ok || r.skipped) ? 'yes' : 'no'];
