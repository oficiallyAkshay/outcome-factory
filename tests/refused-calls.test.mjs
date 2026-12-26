// A call answered permission refused or not found is made once; a limit, a 5xx and a lost login keep their retry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { isStopFault } from '../src/error-kind.mjs';
import { guarded, forget, retryRefused, pruneRefused, refusedKey, SKIPPED } from '../src/refused-call.mjs';
import { runnerFallback, LABEL } from '../src/runner-fallback.mjs';
import { kernelOn } from './fake-gh.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { createApi } from '../src/api.mjs';

const status = (code, text = 'x', more = {}) => Object.assign(new Error(text), { status: code, ...more });
const refuse = () => status(403, 'GitHub answered 403 for o/a');
const calls = () => { const c = { n: 0 }; c.refused = async () => { c.n++; throw refuse(); }; return c; };
const quiet = { log: () => {} };

test('which errors are stop faults', () => {
  for (const e of [refuse(), status(404, 'x', { named: true }), status(410, 'x', { named: true }), new Error('gh: Repository not found'), Object.assign(new Error('x'), { setting: 'missing' }), new Error('HTTP 403: Resource not accessible by integration')])
    assert.ok(isStopFault(e), e.message);
  assert.ok(isStopFault(status(404, 'x'), { named: true }));
  for (const e of [status(404, 'branch'), status(403, 'API rate limit exceeded'), status(403, 'x', { limited: true }), status(403, 'You have exceeded a secondary rate limit'),
    status(403, 'was submitted too quickly'), status(500), status(502), status(401), Object.assign(new Error('x'), { name: 'TimeoutError' }), Object.assign(new Error('x'), { code: 'ECONNRESET' }), status(429), new Error('plain')])
    assert.ok(!isStopFault(e), e.message);
});

test('a refused call is made once across many ticks, and once more after a settings change, a start, forget or Try again', async () => {
  const db = open(':memory:'), c = calls();
  const run = (o = {}) => guarded(db, { name: 'watch', target: 'o/a', settings: { a: 1 }, ...quiet, ...o }, c.refused);
  assert.equal(await run(), SKIPPED);
  for (let i = 0; i < 20; i++) assert.equal(await run(), SKIPPED);
  assert.equal(c.n, 1, 'one call across 21 ticks');
  const alarm = db.alarms().find(a => a.key === 'engine:refused:watch:o/a');
  assert.match(alarm.text, /watch of o\/a was refused.*asks again after a settings change, its next start or Try again/);
  await run({ settings: { a: 2 } }); assert.equal(c.n, 2, 'a settings change');
  await run({ settings: { a: 2 }, start: 'next-start' }); assert.equal(c.n, 3, 'an engine start');
  await run({ settings: { a: 2 }, start: 'next-start' }); assert.equal(c.n, 3);
  assert.ok(forget(db, 'watch', 'o/a')); await run({ settings: { a: 2 }, start: 'next-start' }); assert.equal(c.n, 4, 'forget');
  assert.ok(retryRefused(db, 'engine:refused:watch:o/a')); await run({ settings: { a: 2 }, start: 'next-start' }); assert.equal(c.n, 5, 'Try again');
  assert.equal(retryRefused(db, 'engine:refused:nothing:x'), false);
  assert.equal(retryRefused(db, 'engine:claude-login'), false);
});

test('a success clears the alarm and a new refusal counts from 1', async () => {
  const db = open(':memory:'), key = refusedKey('watch', 'o/a');
  await guarded(db, { name: 'watch', target: 'o/a', ...quiet }, async () => { throw refuse(); });
  assert.equal(db.alarmed(key).count, 1);
  forget(db, 'watch', 'o/a');
  assert.equal(await guarded(db, { name: 'watch', target: 'o/a', ...quiet }, async () => 'read'), 'read');
  assert.equal(db.alarmed(key).count, 0);
  await guarded(db, { name: 'watch', target: 'o/a', ...quiet }, async () => { throw refuse(); });
  assert.equal(db.alarmed(key).count, 1);
});

test('a rate or write limit 403, a 5xx and a 401 keep today\'s retry: thrown, never stored, called every time', async () => {
  for (const e of [status(403, 'API rate limit exceeded'), status(403, 'x', { limited: true }), status(403, 'was submitted too quickly'), status(503), status(401), Object.assign(new Error('t'), { name: 'TimeoutError' })]) {
    const db = open(':memory:'); let n = 0;
    for (let i = 0; i < 3; i++) await assert.rejects(guarded(db, { name: 'watch', target: 'o/a', ...quiet }, async () => { n++; throw e; }));
    assert.equal(n, 3, e.message);
    assert.equal(db.alarmed(refusedKey('watch', 'o/a')).count, 0);
  }
});

test('two passes of one call at the same time make one call', async () => {
  const db = open(':memory:'); let n = 0;
  const slow = async () => { n++; await new Promise(r => setTimeout(r, 20)); throw refuse(); };
  const [a, b] = await Promise.all([1, 2].map(() => guarded(db, { name: 'watch', target: 'o/a', ...quiet }, slow)));
  assert.equal(n, 1); assert.equal(a, SKIPPED); assert.equal(b, SKIPPED);
});

test('a guard that cannot write the database behaves as today and logs one line', async () => {
  const lines = [], db = { kv: () => null, kvDelete: () => {}, alarm: () => { throw new Error('disk'); }, clearAlarm: () => {} };
  await assert.rejects(guarded(db, { name: 'watch', target: 'o/a', log: m => lines.push(m) }, async () => { throw refuse(); }), /403/);
  assert.equal(lines.length, 1);
});

test('a target taken out of the settings clears its alarm', async () => {
  const db = open(':memory:');
  for (const t of ['o/a', 'o/b']) await guarded(db, { name: 'watch', target: t, ...quiet }, async () => { throw refuse(); });
  pruneRefused(db, 'watch', ['o/a']);
  assert.equal(db.alarmed(refusedKey('watch', 'o/a')).count, 1);
  assert.equal(db.alarmed(refusedKey('watch', 'o/b')).count, 0);
});

// A fake GitHub for the runner watch: repository o/bad refuses every read, o/ok answers with no queued run.
function fake({ refuseLent = false } = {}) {
  const seen = [];
  const fetch = async (url, { headers }) => {
    const path = url.replace('https://api.github.com/', ''), token = headers.authorization.slice(7);
    seen.push(`${token} ${path}`);
    const ok = body => new Response(JSON.stringify(body), { status: 200 });
    if ((path === 'repos/o/bad' || path.startsWith('repos/o/bad/')) || (refuseLent && token === 'lent')) return new Response('{}', { status: 403 });
    if (path.includes('/actions/variables/')) return ok({});
    return ok({ workflow_runs: [] });
  };
  return { fetch, seen };
}

test('one refused repository leaves the calls for the other repositories running', async () => {
  const db = open(':memory:'), gh = fake();
  const w = runnerFallback(db, { repos: () => ({ a: { github: 'o/bad' }, b: { github: 'o/ok' } }), kernel: kernelOn(gh.fetch) });
  await w.pass(); await w.pass(); await w.pass();
  assert.equal(gh.seen.filter(s => s.includes('o/bad')).length, 1, 'the refused repository is read once');
  assert.equal(gh.seen.filter(s => s.includes('repos/o/ok/actions/runs?')).length, 3, 'the other repository is read at each pass');
  assert.equal(db.alarmed(refusedKey('runner-watch', 'o/bad')).count, 1);
  assert.equal(db.alarmed(refusedKey('runner-watch', 'o/ok')).count, 0);
});

test('a read refused to the lent sign-in and allowed to the login raises nothing', async () => {
  const db = open(':memory:'), gh = fake({ refuseLent: true });
  const w = runnerFallback(db, { repos: () => ({ a: { github: 'o/ok' } }), kernel: kernelOn(gh.fetch, { lend: async () => ({ token: 'lent' }) }) });
  await w.pass();
  assert.ok(gh.seen.some(s => s.startsWith('lent ')) && gh.seen.some(s => s.startsWith('login ')), 'tried with the lent sign-in, then with the login');
  assert.equal(db.alarms().length, 0);
});

test('a refused read with a login that is not tried again names the sign-in that was not tried', async () => {
  const db = open(':memory:');
  await guarded(db, { name: 'watch', target: 'o/a', lender: true, ...quiet }, async () => { throw Object.assign(refuse(), { signIn: 'login' }); });
  assert.match(db.alarms()[0].text, /another sign-in for this kind of call that was not tried/);
});

test('a run step whose fetch answers Repository not found takes no timed retry; an unknown failure still does', async () => {
  const flow = { id: 'f', steps: [{ id: 'fetch', kind: 'code', run: 'fetch' }] };
  const go = async (id, error) => {
    const db = open(':memory:');
    db.upsertTicket({ id, source: 'test', job: 'f', outcome: 'a' });
    assert.ok(db.startRun({ id: `r-${id}`, ticket: id, job: 'f', runbook: bundleOf({ f: flow }, 'f') }));
    return executeRun(db, `r-${id}`, { runbooks: { f: flow }, code: { fetch: () => { throw error; } }, adapters: {} });
  };
  const gone = await go('N-1', new Error('git fetch: remote: Repository not found.'));
  assert.notEqual(gone.kind, 'retry', JSON.stringify(gone));
  const odd = await go('N-2', new Error('something odd happened'));
  assert.equal(odd.kind, 'retry', JSON.stringify(odd));
});

test('POST /api/alarms/:key/retry makes the next pass call once, and GET /api/stats marks the alarm retry: true', async () => {
  const db = open(':memory:'), c = calls();
  await guarded(db, { name: 'watch', target: 'o/a', ...quiet }, c.refused);
  db.alarm({ key: 'engine:claude-login', text: 'Claude is not signed in.' });
  const api = createApi(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }] }).listen(0, '127.0.0.1');
  await new Promise(r => api.once('listening', r));
  const base = `http://127.0.0.1:${api.address().port}`;
  try {
    const s = await (await fetch(`${base}/api/stats`)).json();
    assert.deepEqual(s.alarms.map(a => [a.key, a.retry ?? false]).sort(), [['engine:claude-login', false], ['engine:refused:watch:o/a', true]]);
    assert.equal((await fetch(`${base}/api/alarms/${encodeURIComponent('engine:nothing')}/retry`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${base}/api/alarms/${encodeURIComponent('engine:claude-login')}/retry`, { method: 'POST' })).status, 404);
    const r = await fetch(`${base}/api/alarms/${encodeURIComponent('engine:refused:watch:o/a')}/retry`, { method: 'POST' });
    assert.equal(r.status, 200);
    await guarded(db, { name: 'watch', target: 'o/a', ...quiet }, c.refused);
    assert.equal(c.n, 2, 'the next pass calls once');
  } finally { api.close(); }
});

test('alarms check runner leaves out a repository whose runner-watch read is refused, however many repositories it holds', async () => {
  const { unreadRunnerCount, READ_KEY } = await import('../src/runner-fallback.mjs');
  const db = open(':memory:'), c = calls(), now = Date.now();
  const repos = { a: { github: 'o/a' }, b: { github: 'o/b' } };
  db.kv(READ_KEY + 'o/a', String(now)); db.kv(READ_KEY + 'o/b', String(now));
  assert.equal(unreadRunnerCount(db, repos, now), 0);
  for (const t of ['o/a', 'o/b']) await guarded(db, { name: 'runner-watch', target: t, settings: 1, ...quiet }, c.refused);
  assert.equal(unreadRunnerCount(db, repos, now), 0);
  db.kvDelete(READ_KEY + 'o/a'); // the skipped repository stamps no read, yet its one alarm names it: it never holds the count
  assert.equal(unreadRunnerCount(db, repos, now), 0);
  forget(db, 'runner-watch', 'o/a'); db.clearAlarm(refusedKey('runner-watch', 'o/a')); db.clearAlarm(refusedKey('runner-watch', 'o/b'));
  assert.equal(unreadRunnerCount(db, repos, now), 1);
});

test('a gh GraphQL not found is made once, and a call made again after an engine start adds nothing to the alarm count', async () => {
  const db = open(':memory:'), key = refusedKey('screen-status', 'o/gone');
  const notFound = () => new Error("GraphQL: Could not resolve to a Repository with the name 'o/gone'. (repository)");
  assert.ok(isStopFault(notFound(), { named: true }));
  let n = 0;
  const run = start => guarded(db, { name: 'screen-status', target: 'o/gone', settings: { a: 1 }, named: true, start, ...quiet }, async () => { n++; throw notFound(); });
  for (let i = 0; i < 5; i++) assert.equal(await run('s1'), SKIPPED);
  assert.equal(n, 1);
  assert.equal(db.alarmed(key).count, 1);
  for (const s of ['s2', 's3', 's4']) { assert.equal(await run(s), SKIPPED); assert.equal(await run(s), SKIPPED); }
  assert.equal(n, 4, 'one call for each engine start');
  assert.equal(db.alarmed(key).count, 1, 'the count stays 1');
  assert.ok(retryRefused(db, key)); await run('s4');
  assert.equal(db.alarmed(key).count, 2, 'Try again counts');
});
