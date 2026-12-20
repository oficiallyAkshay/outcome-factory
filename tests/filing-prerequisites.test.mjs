// The draft check names every prerequisite the engine needs before anything is filed: a repo: label the team lacks, a
// repository with no key in adapters.repos, one in no work stream's values, and a typed proof whose window gives no reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { draftProblems, draftRepos, draftTeam } from '../scripts/check-filing.mjs';

const script = fileURLToPath(new URL('../scripts/check-filing.mjs', import.meta.url));

const proof = (reason = 'readers come back over a weekend') => ({ target: { comparison: '>=', number: 10, unit: 'count' }, window: { count: 3, unit: 'days', reason },
  trigger: { type: 'clock', every: 6, unit: 'hours' }, source: { type: 'metric', provider: 'posthog', name: 'daily readers' }, readOn: 'anywhere' });
const draft = ({ repo = 'web', reason, p = proof(reason) } = {}) => `Readers find the page.

Team: WEB
Repositories: repo:${repo}

## Done when

- Page is reachable
      The page answers on its address.
- Readers keep coming
      Daily readers stay above ten.

\`\`\`proofs
${JSON.stringify([{ line: 2, proof: p }])}
\`\`\`
`;
const live = { team: 'WEB', labels: ['repo:web', 'bug'], repos: ['web', 'api'], key: 'repo', streams: [{ id: 'site', values: ['web'] }] };

test('a draft with a missing label, a missing repository key and a window with no reason names all three', () => {
  const found = draftProblems(draft({ repo: 'ghost', reason: '' }), live).join('\n');
  assert.match(found, /label repo:ghost is missing on team WEB/);
  assert.match(found, /repository ghost has no key in adapters\.repos/);
  assert.match(found, /line 2 proof is refused: window\.reason: missing: a window always gives its reason/);
});

test('a repository with a key in no work stream is named', () => {
  assert.deepEqual(draftProblems(draft({ repo: 'api' }), { ...live, labels: [...live.labels, 'Repo:API'] }),
    ["draft: repository api is in no work stream's values: add it to one"]);
});

test('a typed proof with another fault is named with that fault, and a Proof row of text is refused', () => {
  const { name: _n, ...source } = proof().source;
  assert.deepEqual(draftProblems(draft({ p: { ...proof(), source } }), live), ['draft: proofs[0]: line 2 proof is refused: source.name: missing']);
  const rows = draft().replace('Daily readers stay above ten.', 'Daily readers stay above ten.\n      Proof: Hold >= 10 readers; 3 days; the site\'s analytics; Clock every 6 hours');
  assert.deepEqual(draftProblems(rows, live), ['draft: line 2 holds a Proof row: give its proof as a typed record in a ```proofs block, never as text']);
  assert.match(draftProblems(draft().replace('"line":2', '"line":2,'), live).join(), /the proofs block is not JSON/);
});

test('a complete draft passes, and the team and repositories are read from it', () => {
  assert.deepEqual(draftProblems(draft(), live), []);
  assert.equal(draftTeam(draft()), 'WEB');
  assert.deepEqual(draftRepos('a `repo:` label, repo:web and repo:web, repo:a.b-c.'), ['web', 'a.b-c']);
});

// The script end to end, against a fake engine in a fake home: the same draft fails and the complete one passes.
async function runDraft(text, answer = live, code = 200) {
  const asked = [];
  const srv = (await import('node:http')).createServer((req, res) => {
    asked.push({ url: req.url, auth: req.headers.authorization });
    res.statusCode = code;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(answer));
  }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const home = mkdtempSync(join(tmpdir(), 'of-prereq-'));
  mkdirSync(join(home, '.outcome-factory'));
  writeFileSync(join(home, '.outcome-factory/engine.json'), JSON.stringify({ url: `http://127.0.0.1:${srv.address().port}`, token: 'made-up' }));
  const child = spawn(process.execPath, [script, '--draft', '-'], { env: { ...process.env, HOME: home, USERPROFILE: home } });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stdin.end(text);
  const status = await new Promise(r => child.on('close', r));
  srv.close();
  return { status, out, asked };
}

test('the script fails before any write and names each missing item, and passes a complete draft', async () => {
  const bad = await runDraft(draft({ repo: 'ghost', reason: '' }));
  assert.equal(bad.status, 1);
  for (const want of ['label repo:ghost is missing', 'ghost has no key in adapters.repos', 'window.reason: missing']) assert.ok(bad.out.includes(want), want);
  assert.deepEqual(bad.asked, [{ url: '/api/filing?team=WEB', auth: 'Bearer made-up' }]);
  const good = await runDraft(draft());
  assert.equal(good.status, 0, good.out);
  assert.equal(good.out.trim(), 'draft: ok');
  const down = await runDraft(draft(), { error: 'the tracker did not answer' }, 502);
  assert.equal(down.status, 1);
  assert.match(down.out, /not checked \(the engine answered 502\)/);
});

test('a draft naming a repository fails when the engine cannot be read', async () => {
  const home = mkdtempSync(join(tmpdir(), 'of-prereq-'));
  const child = spawn(process.execPath, [script, '--draft', '-'], { env: { ...process.env, HOME: home, USERPROFILE: home } });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stdin.end(draft());
  assert.equal(await new Promise(r => child.on('close', r)), 1);
  assert.match(out, /not checked/);
});

test('GET /api/filing answers the team labels, the repository keys and the work streams', async () => {
  const tracker = { async labels(team = 'WEB') { return { team, labels: ['repo:web'] }; } };
  const lanes = [{ id: 'site', key: 'repo', values: ['web'], slots: 1 }, { id: 'rest', catchAll: true, slots: 1 }];
  const srv = createApi(open(), { tracker, lanes, repos: { web: {}, api: {} }, rules: { filing: { machines: ['dev Mac'] } } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  assert.deepEqual(await (await fetch(`${base}/api/filing?team=OPS`)).json(),
    { team: 'OPS', labels: ['repo:web'], repos: ['web', 'api'], key: 'repo', streams: [{ id: 'site', values: ['web'] }], machines: ['dev Mac'] });
  srv.close();
  const plain = createApi(open(), {}).listen(0, '127.0.0.1');
  await new Promise(r => plain.once('listening', r));
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${plain.address().port}/api/filing`)).json(), { team: null, labels: null, repos: [], key: 'repo', streams: [], machines: [] });
  plain.close();
  const down = createApi(open(), { tracker: { async labels() { throw new Error('offline'); } }, log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => down.once('listening', r));
  assert.equal((await fetch(`http://127.0.0.1:${down.address().port}/api/filing`)).status, 502);
  down.close();
});

test('the Linear tracker reads every page of the team and workspace labels', async () => {
  const calls = [];
  const pages = [{ nodes: [{ name: 'repo:web' }], pageInfo: { hasNextPage: true, endCursor: 'c1' } }, { nodes: [{ name: 'bug' }], pageInfo: { hasNextPage: false, endCursor: null } }];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.variables);
    return new Response(JSON.stringify({ data: { issueLabels: pages[calls.length - 1] } }), { status: 200, headers: { 'x-ratelimit-requests-remaining': '1000' } });
  };
  const t = linear({ apiKey: 'k', team: ['WEB', 'OPS'], fetchImpl });
  assert.deepEqual(await t.labels(), { team: 'WEB', labels: ['repo:web', 'bug'] });
  assert.deepEqual(calls, [{ k: 'WEB', after: null }, { k: 'WEB', after: 'c1' }]);
});
