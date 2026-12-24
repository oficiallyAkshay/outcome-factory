import { test } from 'node:test';
import assert from 'node:assert/strict';
import { githubPoll, watched } from '../src/github-poll.mjs';
import { scratch } from '../src/proof-scenarios.mjs';
import { tellStuckProofs } from '../src/proof-schedule.mjs';
import { githubHook } from '../adapters/github.mjs';
import { runCanary, runLiveCanary, canaryAfterUpdate, canaryLines } from '../src/proof-canary.mjs';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const on = (event, repo) => ({ target: 'yes', window: null, trigger: { type: 'event', event },
  source: { type: 'judged-text', text: `https://github.com/${repo}`, question: 'How many releases are published?', evidence: [{ type: 'board-query', query: 'reads', select: 'count:' }] }, readOn: 'anywhere' });

// A fake GitHub: each repository's lists, answering 304 while a list is unchanged.
function github() {
  const repos = new Map(), asked = [], pageSize = new Map();
  const of = name => repos.get(name) ?? repos.set(name, { pulls: [], runs: [], releases: [] }).get(name);
  const fetch = async (url, { headers }) => {
    const [, name, what] = /repos\/([^/]+\/[^/]+)\/(pulls|actions\/runs|releases)/.exec(url);
    const list = of(name)[what === 'actions/runs' ? 'runs' : what], etag = `"${name}-${what}-${list.length}"`;
    const head = { etag, 'x-ratelimit-remaining': '4000' };
    const pageNo = Number(new URL(url).searchParams.get('page') ?? 1), size = pageSize.get(name);
    if (size) {
      const part = list.slice((pageNo - 1) * size, pageNo * size);
      if (pageNo * size < list.length) head.link = `<https://api.github.com/repos/${name}/${what}?page=${pageNo + 1}>; rel="next"`;
      asked.push({ name, what, page: pageNo, status: 200 });
      return new Response(JSON.stringify(what === 'actions/runs' ? { workflow_runs: part } : part), { headers: head });
    }
    asked.push({ name, what, status: headers['if-none-match'] === etag ? 304 : 200 });
    if (headers['if-none-match'] === etag) return new Response(null, { status: 304, headers: head });
    return new Response(JSON.stringify(what === 'actions/runs' ? { workflow_runs: list } : list), { headers: head });
  };
  const iso = () => new Date().toISOString();
  return { of, fetch, asked, pageSize,
    release: (name, id) => of(name).releases.push({ id, tag_name: `v${id}`, published_at: iso() }),
    merge: (name, number, branch) => of(name).pulls.push({ number, merged_at: iso(), head: { ref: branch } }),
    run: (name, id, branch) => of(name).runs.push({ id, name: 'canary', path: '.github/workflows/canary.yml', head_branch: branch, updated_at: iso(), conclusion: 'success' }) };
}
const poller = gh => db => githubPoll(db, { fetch: gh.fetch, token: async () => 't' });

test('a release wakes only the proofs of its repository, once, and an unchanged list answers 304', async () => {
  const gh = github(), read = [];
  const w = scratch({ lines: ['A releases [a]', 'B releases [b]'], proofs: { 1: on('release-published', 'o/a'), 2: on('release-published', 'o/b') },
    read: (a, n, line) => { read.push(line); return { value: 1 }; }, clock: { get now() { return Date.now(); } } });
  await w.pass();
  assert.deepEqual([...watched(w.db).keys()].sort(), ['o/a release-published', 'o/b release-published']);
  const p = poller(gh)(w.db);
  gh.release('o/b', 7);
  assert.equal(await p.pass(), 1);
  await w.pass();
  await p.pass(); await w.pass();
  assert.deepEqual(read, [2]);
  assert.ok(gh.asked.some(a => a.status === 304));
  w.db.close();
});

test('a release that came while the proof was locked is read once at the unlock', async () => {
  const gh = github(), clock = { get now() { return Date.now() + this.skip; }, skip: 0 };
  const w = scratch({ lines: ['A releases [a]'], proofs: { 1: on('release-published', 'o/a') }, read: () => ({ value: 1 }), clock });
  w.db.upsertTicket({ id: 'B1', source: 's', parent: 'G', job: 'build', intent: 'open', title: 'Build', line: 1 });
  await w.pass();
  const p = poller(gh)(w.db);
  gh.release('o/a', 1);
  await p.pass(); await w.pass();
  assert.equal(w.reads().length, 0);
  clock.skip = HOUR;
  w.db.upsertTicket({ id: 'B1', source: 's', intent: 'closed' });
  await w.pass(); await w.pass();
  assert.equal(w.reads().length, 1);
  w.db.close();
});

test('an event of a stream that is off is read once when the stream turns on', async () => {
  const w = scratch({ slots: 0, proofs: { 1: { ...on('release-published', 'o/a') } }, read: () => ({ value: 1 }) });
  await w.pass();
  w.db.addEvent({ key: 'r1', source: 'github', type: 'release.published', ticket: null, payload: { repo: 'o/a' } });
  await w.later(MIN);
  assert.equal(w.db.checkIns('G', 1).map(c => c.skipped).join(), 'stream paused');
  await w.later(MIN);
  assert.equal(w.db.checkIns('G', 1).length, 1, 'no second skip while it stays off');
  assert.equal(w.reads().length, 0);
  w.c.configure({ lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2 });
  await w.later(MIN);
  assert.equal(w.reads().length, 1, 'exactly one proof read once the stream is on');
  await w.later(MIN);
  assert.equal(w.reads().length, 1, 'the event is not read again');
  w.db.close();
});

test('a poll follows the next page of CI runs while the oldest run is newer than since, and stops at its cap with a log line', async () => {
  const gh = github(), said = [];
  gh.pageSize.set('o/a', 2);
  const w = scratch({ lines: ['CI is green [a]'], proofs: { 1: on('ci-finished', 'o/a') }, read: () => ({ value: 1 }), clock: { get now() { return Date.now(); } } });
  await w.pass();
  for (let id = 1; id <= 4; id++) gh.run('o/a', id, 'main');
  const p = githubPoll(w.db, { fetch: gh.fetch, token: async () => 't', log: t => said.push(t) });
  assert.equal(await p.pass(), 4);
  assert.deepEqual(gh.asked.map(a => a.page), [1, 2]);
  // The cap: more newer pages than MAX_PAGES say so in the log.
  gh.of('o/a').runs.length = 0;
  for (let id = 1; id <= 14; id++) gh.run('o/a', id, 'main');
  const w2 = scratch({ lines: ['CI is green [a]'], proofs: { 1: on('ci-finished', 'o/a') }, clock: { get now() { return Date.now(); } } });
  await w2.pass();
  const q = githubPoll(w2.db, { fetch: gh.fetch, token: async () => 't', log: t => said.push(t) });
  assert.equal(await q.pass(), 10);
  assert.ok(said.some(t => /stopped at 5 pages/.test(t)));
  assert.equal(w2.db.alarms().filter(a => a.key === 'ghpoll:short:o/a ci-finished').length, 1, 'one alarm for the list that stopped short');
  assert.match(w2.db.alarms().find(a => a.key === 'ghpoll:short:o/a ci-finished').text, /o\/a \(ci-finished\).*minutes/);
  w.db.close(); w2.db.close();
});

test('a read pages back only to the last full read, and the short-read alarm clears at the next complete read', async () => {
  const gh = github(), said = [];
  gh.pageSize.set('o/a', 2);
  const w = scratch({ lines: ['CI is green [a]'], proofs: { 1: on('ci-finished', 'o/a') }, clock: { get now() { return Date.now(); } } });
  await w.pass();
  const p = githubPoll(w.db, { fetch: gh.fetch, token: async () => 't', log: t => said.push(t) });
  // Every item is newer than since, so the first read pages to the cap and alarms.
  for (let id = 1; id <= 14; id++) gh.run('o/a', id, 'main');
  await p.pass();
  assert.equal(w.db.alarms().length, 1);
  // A short read keeps no newest time: the next change reads back as far again.
  gh.asked.length = 0;
  gh.of('o/a').runs.length = 0;
  for (let id = 1; id <= 3; id++) gh.run('o/a', id, 'main');
  await p.pass();
  assert.equal(w.db.alarms().length, 0, 'a complete read clears it');
  assert.equal(said.filter(t => /stopped at 5 pages/.test(t)).length, 1);
  // The complete read stored its newest time: a busy list changing again is read back to it, not to since.
  gh.asked.length = 0;
  for (let id = 4; id <= 20; id++) gh.run('o/a', id, 'main');
  gh.of('o/a').runs.forEach(r => { r.updated_at = new Date(Date.now() - 2 * HOUR).toISOString(); });
  gh.of('o/a').runs.slice(-2).forEach(r => { r.updated_at = new Date().toISOString(); });
  await p.pass();
  assert.deepEqual(gh.asked.map(a => a.page), [1], 'the first page already holds items older than the last read');
  assert.equal(w.db.alarms().length, 0);
  w.db.close();
});

test('a list that stopped at the page cap goes on from where it stopped until it reaches since, then clears the alarm', async () => {
  const gh = github(), said = [];
  gh.pageSize.set('o/a', 2);
  const w = scratch({ lines: ['CI is green [a]'], proofs: { 1: on('ci-finished', 'o/a') }, clock: { get now() { return Date.now(); } } });
  await w.pass();
  const p = githubPoll(w.db, { fetch: gh.fetch, token: async () => 't', log: t => said.push(t) });
  // 24 runs newer than since, the newest first: the first cycle reads 5 pages of 2 and stops short.
  for (let id = 1; id <= 24; id++) gh.run('o/a', id, 'main');
  gh.of('o/a').runs.forEach((r, i) => { r.updated_at = new Date(Date.now() + (24 - i) * 5 * MIN).toISOString(); });
  assert.equal(await p.pass(), 10);
  const kept = () => JSON.parse(w.db.kv('ghpoll:o/a ci-finished'));
  assert.ok(kept().resume && !('newest' in kept()), 'the stop is saved, no newest yet');
  assert.equal(w.db.alarms().length, 1);
  // The next cycle does not read the same five pages again: the head, then the next five pages.
  gh.asked.length = 0;
  assert.equal(await p.pass(), 10);
  assert.deepEqual(gh.asked.map(a => a.page), [1, 6, 7, 8, 9, 10]);
  assert.equal(w.db.alarms().length, 1, 'still one alarm while it catches up');
  gh.asked.length = 0;
  assert.equal(await p.pass(), 4);
  assert.equal(w.db.alarms().length, 0, 'the alarm clears once the older part is read');
  assert.ok(Number.isFinite(kept().newest) && !kept().resume, 'one whole read sets newest');
  w.db.close();
});

test('a run that arrived by the webhook is not stored again by the poll', async () => {
  const gh = github();
  const w = scratch({ lines: ['CI is green [a]'], proofs: { 1: on('ci-finished', 'o/a') }, read: () => ({ value: 1 }), clock: { get now() { return Date.now(); } } });
  await w.pass();
  gh.run('o/a', 9, 'main');
  const hooked = githubHook().event({ action: 'completed', repository: { full_name: 'o/a' }, workflow_run: gh.of('o/a').runs[0] }, { headers: { 'x-github-event': 'workflow_run' } });
  assert.ok(w.db.addEvent(hooked));
  assert.equal(await poller(gh)(w.db).pass(), 0);
  w.db.close();
});

test('the canary runs once for each engine version, parks its outcome and alarms on a failed line', async () => {
  const w = scratch({ lines: ['A releases [a]'], proofs: {}, read: () => ({ value: 1 }) }), ran = [];
  let mode = 'off';
  const go = version => canaryAfterUpdate(w.db, { repo: 'o/t' }, version, { api: async () => ({ lanes: [{ id: 'OF-System', mode }] }), repoName: 't',
    run: async (repo, o) => { ran.push([version, o.restart]); return [{ name: 'release published', ok: false }]; } });
  assert.equal(await go('1'), 'skipped', 'a stream that is off is recorded as a skip');
  assert.equal(w.db.kv('proofcanary:version'), null, 'and tried again later');
  mode = 'live';
  assert.match(await go('1'), /release published/);
  assert.equal(await go('1'), null);
  assert.deepEqual(ran, [['1', false]]);
  assert.equal(JSON.parse(w.db.kv('proofcanary:last')).ok, false);
  assert.ok(w.db.alarms().some(a => a.key === 'proof-canary'));
  w.db.close();
});

test('a passing canary run writes proofcanary:last with the version, the time and each wake type\'s result', async () => {
  const w = scratch({ lines: ['A releases [a]'], proofs: {}, read: () => ({ value: 1 }) });
  const res = await canaryAfterUpdate(w.db, { repo: 'o/t' }, '2', { api: async () => ({ lanes: [{ id: 'OF-System', mode: 'live' }] }), repoName: 't', now: () => Date.parse('2026-12-23T10:00:00Z'),
    run: async () => [{ name: 'ticket done', ok: true, readings: 1, seconds: 4 }, { name: 'release published', ok: true, readings: 1, seconds: 9 }, { name: 'stream off', ok: false, skipped: true, readings: 0, seconds: null }] });
  assert.equal(res, null);
  assert.deepEqual(JSON.parse(w.db.kv('proofcanary:last')), { version: '2', at: '2026-12-23T10:00:00.000Z', ok: true, error: null,
    results: [{ name: 'ticket done', result: 'pass', readings: 1, seconds: 4 }, { name: 'release published', result: 'pass', readings: 1, seconds: 9 }, { name: 'stream off', result: 'skip', readings: 0, seconds: null }] });
  assert.ok(!w.db.alarms().some(a => a.key === 'proof-canary'));
  w.db.close();
});

test('a comment wakes a report-landed proof', async () => {
  const w = scratch({ proofs: { 1: on('report-landed', 'o/a') }, read: () => ({ value: 1 }) });
  await w.pass();
  w.clock.now += MIN;
  w.db.addEvent({ key: 'n', source: 'linear', type: 'note', ticket: 'G-s1', payload: { text: 'the report is attached' } });
  await w.later(MIN);
  assert.equal(w.reads().length, 1);
  w.db.close();
});

test('an event proof nothing wakes for 3 days raises one alarm', async () => {
  const w = scratch({ proofs: { 1: on('release-published', 'o/a') } });
  await w.pass();
  tellStuckProofs(w.db);
  assert.equal(w.db.alarms().filter(a => a.key === 'proofs-stuck').length, 0);
  w.clock.now += 3 * DAY;
  tellStuckProofs(w.db);
  assert.match(w.db.alarms().find(a => a.key === 'proofs-stuck').text, /G line 1 \(release-published\)/);
  w.db.close();
});

test('a proof read every day still alarms after 4 hourly passes of days, and one an event woke does not', async () => {
  const w = scratch({ lines: ['A releases [a]', 'B releases [b]'], proofs: { 1: on('release-published', 'o/a'), 2: on('release-published', 'o/b') }, read: () => ({ value: 0 }) });
  await w.pass();
  for (const r of ['o/a', 'o/b']) w.db.kv(`ghpoll:${r} release-published`, JSON.stringify({ seen: [] })); // each repository has no release
  for (let h = 0; h < 96; h++) {
    w.clock.now += HOUR;
    if (h === 80) w.db.addEvent({ key: 'rb', source: 'github', type: 'release.published', ticket: null, payload: { repo: 'o/b', at: w.clock.now } });
    await w.pass();
  }
  tellStuckProofs(w.db);
  const text = w.db.alarms().find(a => a.key === 'proofs-stuck')?.text ?? '';
  assert.match(text, /G line 1 \(release-published/);
  assert.doesNotMatch(text, /line 2/);
  w.db.close();
});

test('a report-landed proof no report woke for 3 days is read once a day', async () => {
  const w = scratch({ proofs: { 1: on('report-landed', 'o/a') }, read: () => ({ value: 0 }) });
  await w.pass();
  w.clock.now += 2 * DAY;
  await w.pass();
  const before = w.reads().length;
  w.clock.now += 2 * DAY;
  await w.pass();
  assert.ok(w.reads().length > before, 'read after 3 quiet days');
  const mid = w.reads().length;
  w.clock.now += DAY + HOUR;
  await w.pass();
  assert.ok(w.reads().length > mid, 'read again a day later');
  w.db.close();
});

test('a stuck-proof alarm whose text changes updates in place and records no recovery', async () => {
  const w = scratch({ proofs: { 1: on('report-landed', 'o/a') }, read: () => ({ value: 0 }) });
  await w.pass();
  w.clock.now += 3 * DAY;
  tellStuckProofs(w.db);
  const first = w.db.alarms().find(a => a.key === 'proofs-stuck').text;
  await w.pass(); // the daily read sets its last check, so the text gains "nothing can emit it"
  tellStuckProofs(w.db);
  const row = w.db.alarms().find(a => a.key === 'proofs-stuck');
  assert.notEqual(row.text, first);
  assert.ok(row.count > 0 && row.text !== 'recovered');
  assert.deepEqual(JSON.parse(row.recovered_at ?? '[]'), []);
  w.db.close();
});

test('a stuck-proof alarm stays up while its stream is paused and records no recovery', async () => {
  const w = scratch({ proofs: { 1: on('report-landed', 'o/a') }, read: () => ({ value: 0 }) });
  await w.pass();
  w.clock.now += 3 * DAY;
  tellStuckProofs(w.db);
  const text = w.db.alarms().find(a => a.key === 'proofs-stuck').text;
  tellStuckProofs(w.db, w.db.now(), { paused: () => true });
  const row = w.db.alarms().find(a => a.key === 'proofs-stuck');
  assert.equal(row.text, text);
  assert.deepEqual(JSON.parse(row.recovered_at ?? '[]'), []);
  w.db.close();
});

test('a paused stream raises no new stuck-proof alarm', async () => {
  const w = scratch({ proofs: { 1: on('report-landed', 'o/a') }, read: () => ({ value: 0 }) });
  await w.pass();
  w.clock.now += 3 * DAY;
  tellStuckProofs(w.db, w.db.now(), { paused: () => true });
  assert.equal(w.db.alarms().find(a => a.key === 'proofs-stuck'), undefined);
  w.db.close();
});

test('the canary passes against a fake GitHub', { timeout: 120_000 }, async () => {
  const gh = github();
  let id = 0;
  const side = { ready: async () => 'main', merge: async ticket => { gh.merge('o/c', ++id, `of/${ticket}`); gh.run('o/c', id, 'main'); return id; }, release: async () => gh.release('o/c', ++id) };
  const results = await runCanary('o/c', { github: side, poll: poller(gh), every: 50, limit: 20_000 });
  assert.equal(canaryLines(results).at(-1), 'yes', canaryLines(results).join('\n'));
});

test('the live canary files one outcome and one build ticket, and reads one reading for each wake type', async () => {
  let t = 1_000_000, mode = 'live', off = [];
  const lines = new Map(), calls = [];
  const read = n => { if (!lines.has(n)) lines.set(n, []); lines.get(n).push({ value: 1, made: t }); };
  const github = { ready: async () => 'main', mergedAt: async () => t, release: async () => { if (lines.has(100)) (mode === 'off' ? off.push({ skipped: 'stream paused' }) : read(9)); } };
  const api = async (method, path, body) => {
    calls.push(`${method} ${path}`);
    if (path === '/api/lanes') return { lanes: [{ id: 'OF-System', mode: 'live' }] };
    if (path === '/api/goals') { assert.equal(body.stream, 'OF-System'); return { id: 'OF-1' }; }
    if (path === '/api/filing') { for (let n = 1; n <= 8; n++) read(n); return { receipt: { rows: [{ row: 'outcome', id: 'OF-1' }, { row: 'ticket', id: 'OF-2' }] } }; }
    if (path.endsWith('/proof') && method === 'GET') { const n = Number(path.split('/')[5]); return { checkIns: n === 9 ? [...off, ...lines.get(9) ?? []] : lines.get(n) ?? [] }; }
    if (path.endsWith('/proof')) { lines.set(100, true); return {}; }
    if (path === '/api/tickets/OF-2') return { stage: 'done', entries: [{ kind: 'status', body: { status: 'Done' }, at: t }], runs: [{ state: 'done', ended: t }] };
    if (path.startsWith('/api/runs')) return [];
    if (path.startsWith('/api/lanes/')) { mode = body.mode; if (mode === 'live' && off.length) read(9); }
    return {};
  };
  const results = await runLiveCanary('o/c', { api, repoName: 'c', github, every: 1, now: () => (t += 1), sleep: async () => {} });
  assert.equal(canaryLines(results).at(-1), 'yes', canaryLines(results).join('\n'));
  assert.equal(results.length, 10);
  assert.ok(calls.includes('POST /api/engine/restart'));
  assert.equal(mode, 'live');
});

test('a live canary that fails part way puts its test outcome in Backlog', async () => {
  const calls = [];
  const api = async (method, path, body) => {
    calls.push([method, path, body]);
    if (path === '/api/lanes') return { lanes: [{ id: 'OF-System', mode: 'live' }] };
    if (path === '/api/goals') return { id: 'OF-1' };
    if (path === '/api/filing') return { faults: ['the tracker is down'] };
    return {};
  };
  const github = { ready: async () => 'main', release: async () => ({}) };
  await assert.rejects(runLiveCanary('o/c', { api, repoName: 'c', github, every: 1, sleep: async () => {} }), /build ticket was not filed/);
  assert.deepEqual(calls.filter(([m, p]) => m === 'PUT' && p.endsWith('/sign')), [['PUT', '/api/tickets/OF-1/sign', { signed: true }]]);
});

test('a live canary delay runs from the source event to when the engine stored the reading', async () => {
  let t = 1_000_000;
  const PUBLISHED = 500_000, STORED = PUBLISHED + 53_000;
  const lines = new Map();
  const read = (n, made = t, got = t) => lines.set(n, [{ value: 1, made, got }]);
  const github = { ready: async () => 'main', mergedAt: async () => t, release: async () => ({ published_at: new Date(PUBLISHED).toISOString() }) };
  const api = async (method, path) => {
    if (path === '/api/lanes') return { lanes: [{ id: 'OF-System', mode: 'live' }] };
    if (path === '/api/goals') return { id: 'OF-1' };
    // The reader gives the release's own time as `made`; the engine stored the reading 53 s after the release.
    if (path === '/api/filing') { for (let n = 1; n <= 8; n++) read(n); read(7, PUBLISHED, STORED); return { receipt: { rows: [{ row: 'ticket', id: 'OF-2' }] } }; }
    if (path.endsWith('/proof') && method === 'GET') return { checkIns: lines.get(Number(path.split('/')[5])) ?? [] };
    if (path === '/api/tickets/OF-2') return { stage: 'done', entries: [{ kind: 'status', body: { status: 'Done' }, at: t }], runs: [{ state: 'done', ended: t }] };
    if (path.startsWith('/api/runs')) return [{ state: 'running', lane: 'OF-System', ticket: 'OF-9' }];
    return {};
  };
  const results = await runLiveCanary('o/c', { api, repoName: 'c', github, every: 1, now: () => (t += 1), sleep: async () => {} });
  assert.equal(results.find(r => r.name === 'release published').seconds, 53);
});

test('the runs of a push are read for each repository with a required check, with no proof waiting: one page, each run and each rerun once', async () => {
  const gh = github(), w = scratch({ lines: ['A line [a]'], proofs: {}, read: () => ({ value: 1 }), clock: { get now() { return Date.now(); } } });
  const p = githubPoll(w.db, { fetch: gh.fetch, token: async () => 't', repos: () => ({ a: { github: 'o/a', requiredCheck: 'gate' }, b: { github: 'o/b' } }) });
  const finished = () => w.db.pendingEvents().filter(e => e.type === 'check.finished').map(e => [e.payload.repo, e.payload.run, e.payload.attempt]);
  gh.run('o/a', 1, 'main'); gh.run('o/b', 2, 'main');
  assert.equal(await p.pass(), 1);
  assert.equal(await p.pass(), 0, 'an unchanged list answers 304');
  assert.ok(gh.asked.every(a => a.name === 'o/a'), 'a repository with no required check is not read');
  gh.of('o/a').runs.push({ ...gh.of('o/a').runs[0], run_attempt: 2 });
  assert.equal(await p.pass(), 1, 'the rerun is a result of its own');
  assert.deepEqual(finished(), [['o/a', 1, 1], ['o/a', 1, 2]]);
  gh.pageSize.set('o/a', 1); gh.asked.length = 0;
  await p.pass();
  assert.equal(gh.asked.length, 1, 'one page only');
  w.db.close();
});

test('with no webhook, the poll of a red repository lists the culprit workflow runs, and a green one does not', async () => {
  const w = scratch({ lines: ['A line [a]'], proofs: {}, read: () => ({ value: 1 }), clock: { get now() { return Date.now(); } } });
  const urls = [], iso = new Date().toISOString();
  const fetch = async url => {
    urls.push(url);
    const culprit = url.includes('event=workflow_run');
    const runs = culprit ? [{ id: 9, name: 'culprit', display_title: 'culprit of c1', head_branch: 'main', updated_at: iso, conclusion: 'success' }, { id: 8, name: 'other', updated_at: iso, conclusion: 'success' }] : [];
    return new Response(JSON.stringify({ workflow_runs: runs }), { headers: { 'x-ratelimit-remaining': '4000' } });
  };
  const p = githubPoll(w.db, { fetch, token: async () => 't', repos: () => ({ a: { github: 'o/a', requiredCheck: 'gate' }, b: { github: 'o/b', requiredCheck: 'gate' } }) });
  const listed = repo => urls.filter(u => u.includes(`repos/${repo}/`) && u.includes('event=workflow_run'));
  w.db.kv('mainred:o/a', JSON.stringify({ red: true, sha: 'c1' }));
  await p.pass();
  assert.equal(listed('o/a').length, 1, 'a red repository lists the runs of the event workflow_run');
  assert.equal(listed('o/b').length, 0, 'a green one does not');
  assert.equal(urls.filter(u => u.includes('event=push')).length, 2, 'the runs of a push are still read for both');
  const events = w.db.pendingEvents().filter(e => e.payload.name === 'culprit');
  assert.deepEqual(events.map(e => e.payload.run), [9], 'only the culprit workflow\'s run becomes an event');
  // An open repair with no answer keeps the list read though main passes; an answered one stops it.
  w.db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open', roles: ['main-repair'] });
  w.db.kv('mainred:o/b', JSON.stringify({ red: false, ticket: 'T-1' }));
  urls.length = 0; await p.pass();
  assert.equal(listed('o/b').length, 1, 'a repair with no answer yet');
  w.db.kv('mainred:o/b', JSON.stringify({ red: false, ticket: 'T-1', answer: { sha: 'c1', key: 'k' } }));
  urls.length = 0; await p.pass();
  assert.equal(listed('o/b').length, 0, 'an answered repair');
  w.db.close();
});

// A fake GitHub that answers each token with its own allowance; `hang` makes a token's request never answer.
function byToken(left, hang = new Set()) {
  const used = [];
  const fetch = async (url, { headers }) => {
    const token = headers.authorization.replace('Bearer ', '');
    used.push(token);
    if (hang.has(token)) return new Promise(() => {});
    return new Response(JSON.stringify([]), { headers: { etag: `"${token}"`, 'x-ratelimit-remaining': String(left[token] ?? 4000), 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) } });
  };
  return { fetch, used };
}
const waiting = (repo, event) => scratch({ lines: ['A [a]'], proofs: { 1: on(event, repo) }, read: () => ({ value: 1 }), clock: { get now() { return Date.now(); } } });

test('a lent sign-in with 100 calls left does not stop the lists, and the next read uses another sign-in', async () => {
  const w = waiting('o/a', 'release-published'), w2 = waiting('o/b', 'release-published');
  await w.pass();
  w.db.upsertTicket({ id: 'B1', source: 's', parent: 'G', job: 'build', intent: 'open', title: 'Build', line: 1 });
  const g = byToken({ lentA: 100 }), spent = [];
  const queue = ['lentA', 'lentB'];
  const lend = async () => { const token = queue[0]; return { token, spent: () => { spent.push(token); queue.shift(); }, low: () => {} }; };
  const p = githubPoll(w.db, { fetch: g.fetch, token: async () => 'login', lend, repos: () => ({ a: { github: 'o/a' }, b: { github: 'o/b' } }) });
  await p.pass();
  await p.pass();
  assert.deepEqual(spent, ['lentA'], 'the pool is told the sign-in is spent');
  assert.ok(g.used.includes('lentB'), 'the next read used another sign-in');
  assert.ok(!g.used.includes('login'), 'the login was never needed');
  assert.ok(g.used.length >= 2, 'the lists were not stopped');
  w.db.close(); w2.db.close();
});

test('a request that never answers ends at its time limit and the next pass runs', async () => {
  const w = waiting('o/a', 'release-published');
  await w.pass();
  const hang = new Set(['login']), g = byToken({}, hang);
  const p = githubPoll(w.db, { fetch: g.fetch, token: async () => 'login', requestMs: 20 });
  await assert.rejects(p.pass(), e => e.timedOut && /no answer/.test(e.message));
  hang.clear();
  await p.pass();
  assert.equal(g.used.length, 2, 'the second pass made its request');
  w.db.close();
});

test('a poll with no answer for 5 minutes raises an alarm that names the cause and starts again by itself', async () => {
  const w = waiting('o/a', 'release-published');
  await w.pass();
  let t = Date.now();
  const g = byToken({ login: 100 });
  const p = githubPoll(w.db, { fetch: g.fetch, token: async () => 'login', now: () => t });
  await p.pass(); // answered: the login has 100 left and holds its own reads
  t += 6 * MIN;
  await p.pass();
  const alarm = w.db.alarms().find(a => a.key === 'ghpoll:silent');
  assert.ok(alarm, 'an alarm is raised');
  assert.match(alarm.text, /no answer for \d+ minutes: the login sign-in held by its allowance; it starts again/);
  await p.pass();
  assert.equal(g.used.length, 2, 'the poll read again after the restart');
  w.db.close();
});
