import { test } from 'node:test';
import assert from 'node:assert/strict';
import { githubPoll, watched } from '../src/github-poll.mjs';
import { scratch } from '../src/proof-scenarios.mjs';
import { tellStuckProofs } from '../src/proof-schedule.mjs';
import { runCanary, canaryLines } from '../src/proof-canary.mjs';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const on = (event, repo) => ({ target: { comparison: '>=', number: 1, unit: 'count' }, window: null, trigger: { type: 'event', event },
  source: { type: 'web-page', url: `https://github.com/${repo}`, read: 'releases' }, readOn: 'anywhere' });

// A fake GitHub: each repository's lists, answering 304 while a list is unchanged.
function github() {
  const repos = new Map(), asked = [];
  const of = name => repos.get(name) ?? repos.set(name, { pulls: [], runs: [], releases: [] }).get(name);
  const fetch = async (url, { headers }) => {
    const [, name, what] = /repos\/([^/]+\/[^/]+)\/(pulls|actions\/runs|releases)/.exec(url);
    const list = of(name)[what === 'actions/runs' ? 'runs' : what], etag = `"${name}-${what}-${list.length}"`;
    const head = { etag, 'x-ratelimit-remaining': '4000' };
    asked.push({ name, what, status: headers['if-none-match'] === etag ? 304 : 200 });
    if (headers['if-none-match'] === etag) return new Response(null, { status: 304, headers: head });
    return new Response(JSON.stringify(what === 'actions/runs' ? { workflow_runs: list } : list), { headers: head });
  };
  const iso = () => new Date().toISOString();
  return { of, fetch, asked,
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
  const w = scratch({ slots: 0, proofs: { 1: { ...on('release-published', 'o/a') } } });
  await w.pass();
  w.db.addEvent({ key: 'r1', source: 'github', type: 'release.published', ticket: null, payload: { repo: 'o/a' } });
  await w.later(MIN);
  assert.equal(w.db.checkIns('G', 1).map(c => c.skipped).join(), 'stream paused');
  await w.later(MIN);
  assert.equal(w.db.checkIns('G', 1).length, 1, 'no second skip while it stays off');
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

test('the canary passes against a fake GitHub', { timeout: 120_000 }, async () => {
  const gh = github();
  let id = 0;
  const side = { ready: async () => 'main', merge: async ticket => { gh.merge('o/c', ++id, `of/${ticket}`); gh.run('o/c', id, 'main'); return id; }, release: async () => gh.release('o/c', ++id) };
  const results = await runCanary('o/c', { github: side, poll: poller(gh), every: 50, limit: 20_000 });
  assert.equal(canaryLines(results).at(-1), 'yes', canaryLines(results).join('\n'));
});
