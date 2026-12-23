import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runnerFallback, LABEL } from '../src/runner-fallback.mjs';

const MIN = 60_000;
// A fake GitHub: queued runs with their jobs, a variable, and the calls made.
function github({ jobs, variable = true }) {
  const calls = [], t = { now: 10 * MIN };
  const fetch = async (url, { method }) => {
    const path = url.replace('https://api.github.com/', '');
    calls.push(`${method} ${path}`);
    const ok = body => new Response(JSON.stringify(body ?? {}), { status: 200 });
    if (path.startsWith('repos/o/a/actions/runs?')) return ok({ workflow_runs: [{ id: 7, html_url: 'https://x/runs/7' }] });
    if (path.includes('/runs/7/jobs')) return ok({ jobs });
    if (path.endsWith('/runs/7') && method === 'GET') return ok({ status: 'completed' });
    if (method === 'DELETE') return new Response(null, { status: variable ? 204 : 404 });
    return ok();
  };
  return { fetch, calls, t };
}
const alarms = [];
const db = { alarm: a => alarms.push(a) };
const make = (gh, extra = {}) => runnerFallback(db, { repos: () => ({ a: { github: 'o/a' }, b: { github: 'o/a' } }), fetch: gh.fetch, token: async () => 't', now: () => gh.t.now, ...extra });

test('a railway-ci job that waited over 3 minutes moves its run to GitHub with one alarm', async () => {
  alarms.length = 0;
  const gh = github({ jobs: [{ status: 'queued', labels: [LABEL], created_at: new Date(5 * MIN).toISOString() }] });
  assert.equal(await make(gh).pass(), 1);
  const order = gh.calls.filter(c => !c.startsWith('GET'));
  assert.deepEqual(order, ['DELETE repos/o/a/actions/variables/CI_RUNNER', 'POST repos/o/a/actions/runs/7/cancel', 'POST repos/o/a/actions/runs/7/rerun']);
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /o\/a: no Railway runner/);
  assert.match(alarms[0].text, /CI_RUNNER was removed/);
});

test('a job that waited less than 3 minutes, or has another label, is left alone', async () => {
  alarms.length = 0;
  for (const j of [{ status: 'queued', labels: [LABEL], created_at: new Date(8 * MIN).toISOString() }, { status: 'queued', labels: ['ubuntu-latest'], created_at: new Date(1 * MIN).toISOString() }]) {
    const gh = github({ jobs: [j] });
    assert.equal(await make(gh).pass(), 0);
    assert.deepEqual(gh.calls.filter(c => !c.startsWith('GET')), []);
  }
  assert.equal(alarms.length, 0);
});

test('a repository whose variable is already gone still has its run moved', async () => {
  alarms.length = 0;
  const gh = github({ variable: false, jobs: [{ status: 'queued', labels: [LABEL], created_at: new Date(1 * MIN).toISOString() }] });
  assert.equal(await make(gh).pass(), 1);
  assert.ok(gh.calls.includes('POST repos/o/a/actions/runs/7/rerun'));
  assert.doesNotMatch(alarms[0].text, /removed/);
});
