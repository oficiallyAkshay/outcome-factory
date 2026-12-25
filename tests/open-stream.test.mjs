// `outcome-factory open-stream <name>` (src/open-stream.mjs, docs/filing.md): one command opens a work stream for a new repository,
// against a fake GitHub (the `gh` calls, with real git on a local bare remote) and a fake Linear (GraphQL over fetchImpl).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { exec } from '../adapters/exec.mjs';
import { openStream, openStreamText, addToConfig } from '../src/open-stream.mjs';

const NAME = 'demo-app', SLUG = `acme/${NAME}`;

// A fake GitHub: the gh calls the command makes, kept in `hub`. git is real, with a bare folder as the remote.
function fakeGithub(root, { protectionFails = false } = {}) {
  const hub = { repos: new Map(), writes: [], remote: join(root, 'remote.git') };
  const run = async (cmd, args, opts = {}) => {
    if (cmd === 'git') return exec(cmd, args, opts);
    const key = args.join(' '), repo = hub.repos.get(SLUG);
    const fail = m => Object.assign(new Error(m), {});
    if (args[0] === 'repo' && args[1] === 'view') { if (!repo) throw fail('GraphQL: Could not resolve to a Repository'); return repo.branch ?? ''; }
    if (args[0] === 'repo' && args[1] === 'create') { hub.writes.push(key); hub.repos.set(args[2], { auto: false, protection: null, branch: '' }); execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', hub.remote]); return ''; }
    if (args[0] === 'repo' && args[1] === 'clone') { hub.writes.push('clone'); execFileSync('git', ['clone', '-q', hub.remote, args[3]], { stdio: 'ignore' }); return ''; }
    if (key.endsWith('--jq .allow_auto_merge')) return String(repo.auto);
    if (args.includes('PATCH') && args[args.length - 1] === 'allow_auto_merge=true') { hub.writes.push('auto-merge'); repo.auto = true; return ''; }
    if (args[1]?.endsWith('/protection/required_status_checks') && args.length === 2) {
      if (!repo.protection) throw fail('gh: Branch not protected (HTTP 404)');
      return JSON.stringify({ strict: false, contexts: [], checks: repo.protection.required_status_checks.checks });
    }
    if (args.includes('PUT')) { if (protectionFails) throw fail('gh: Upgrade to GitHub Pro to enable this feature (HTTP 403)'); hub.writes.push('protection'); repo.protection = JSON.parse(opts.input); return ''; }
    throw fail(`the fake GitHub does not know: ${key}`);
  };
  // The seed's push is the first commit: the default branch exists from then on.
  const after = async () => { const r = hub.repos.get(SLUG); if (r && !r.branch) { try { r.branch = execFileSync('git', ['--git-dir', hub.remote, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim(); } catch {} } };
  const both = async (...a) => { const out = await run(...a); await after(); return out; };
  // The gh calls reach the same fake through the kernel's gh.
  return { hub, run: both, kernel: { gh: (args, o) => both('gh', args, o) } };
}

// A fake Linear: the label queries and the label mutation, as the real adapter sends them.
function fakeLinear(labels = ['repo:app']) {
  const made = [];
  const fetchImpl = async (_url, init) => {
    const { query, variables } = JSON.parse(init.body);
    let data;
    if (/teams\(filter/.test(query)) data = { teams: { nodes: [{ id: 'team-1' }] } };
    else if (/issueLabelCreate/.test(query)) { made.push(variables.input.name); labels.push(variables.input.name); data = { issueLabelCreate: { issueLabel: { id: `label-${made.length}` } } }; }
    else if (/eqIgnoreCase/.test(query)) { const n = labels.find(l => l.toLowerCase() === variables.n.toLowerCase()); data = { issueLabels: { nodes: n ? [{ id: `id-${n}` }] : [] } }; }
    else if (/issueLabels\(first/.test(query)) data = { issueLabels: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: labels.map(name => ({ name })) } };
    else throw new Error(`the fake Linear does not know: ${query.slice(0, 60)}`);
    return new Response(JSON.stringify({ data }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000', 'x-ratelimit-requests-reset': '0' }) });
  };
  return { fetchImpl, labels, made, tracker: linear({ apiKey: 'made-up', team: 'TST', fetchImpl }) };
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'of-stream-')), file = join(root, 'outcome-factory.json');
  const config = {
    port: 7420, db: 'state/work.db', runbooks: 'runbooks', workflows: 'workflows',
    lanes: [{ id: 'app', key: 'repo', values: ['app'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1 }],
    adapters: { tracker: { kind: 'linear', team: 'TST' }, github: { repo: 'acme/app' }, repos: { app: { path: join(root, 'repos/app'), github: 'acme/app' } },
      agent: { preset: 'claude-code', remoteSlots: { cmd: ['jobs'], slots: 1, repos: ['app'] } } },
  };
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  return { root, file, config };
}

const writeCalls = hub => hub.writes.length;

test('one command opens a stream: the config gains only the repository, its lane and its remote-cell entry', async () => {
  const { root, file, config } = setup(), gh = fakeGithub(root), lin = fakeLinear();
  const r = await openStream({ name: NAME, config: file, tracker: lin.tracker, run: gh.run, kernel: gh.kernel });
  assert.equal(r.ok, true, openStreamText(r));
  assert.deepEqual(r.rows.map(x => [x.step, x.status]), [['repository', 'done'], ['clone', 'done'], ['seed', 'done'], ['auto-merge', 'done'], ['protection', 'done'], ['labels', 'done'], ['config', 'done']]);

  const expected = structuredClone(config);
  expected.adapters.repos[NAME] = { path: join(root, 'repos', NAME), github: SLUG };
  expected.lanes.splice(1, 0, { id: NAME, key: 'repo', values: [NAME], slots: 1, mode: 'live' });
  expected.adapters.agent.remoteSlots.repos.push(NAME);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), expected);
  assert.deepEqual(JSON.parse(readFileSync(`${file}.before-${NAME}`, 'utf8')), config);

  // The repository holds the seed on its default branch, with the gate required and auto-merge on.
  for (const f of ['AGENTS.md', '.gitignore', '.github/workflows/gate.yml']) assert.ok(existsSync(join(root, 'repos', NAME, f)), f);
  assert.equal(execFileSync('git', ['--git-dir', gh.hub.remote, 'log', '--format=%an', '-1'], { encoding: 'utf8' }).trim(), 'Outcome Factory');
  const repo = gh.hub.repos.get(SLUG);
  assert.equal(repo.auto, true);
  assert.deepEqual(repo.protection.required_status_checks.checks.map(c => c.context), ['gate']);
  assert.deepEqual(lin.made, [`repo:${NAME}`, `stream:${NAME}`]);

  // What a person or another repository must still do is printed, the job service's list among it.
  assert.equal(r.todo.length, 1);
  assert.match(openStreamText(r), /todo\s+Add demo-app to the job service's repository list, in the job service's own repository/);
});

test('a second run changes nothing and writes nothing', async () => {
  const { root, file } = setup(), gh = fakeGithub(root), lin = fakeLinear();
  await openStream({ name: NAME, config: file, tracker: lin.tracker, run: gh.run, kernel: gh.kernel });
  const before = readFileSync(file, 'utf8'), writes = writeCalls(gh.hub), made = lin.made.length;
  const again = await openStream({ name: NAME, config: file, tracker: lin.tracker, run: gh.run, kernel: gh.kernel });
  assert.equal(again.ok, true);
  assert.ok(again.rows.every(x => x.status === 'already'), openStreamText(again));
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(writeCalls(gh.hub), writes);
  assert.equal(lin.made.length, made);
});

test('a one-ticket filing plan into the new stream passes the filing check, and was refused before', async () => {
  const { root, file } = setup(), gh = fakeGithub(root), lin = fakeLinear();
  const plan = { key: 'first', outcome: { title: 'Parent: the new app answers one question', goal: 'The new app answers one question.',
    lines: [{ title: 'One answer', detail: 'The app answers one question.' }], reasons: [{ line: 1, reason: 'A test shows it.' }] },
    tickets: [{ key: 'answer', title: 'Answer the question', body: 'The app answers nothing yet.', done: ['The app answers, with a test that fails without the change.'], repo: NAME, line: 1 }], fates: [] };
  const send = async () => {
    const raw = JSON.parse(readFileSync(file, 'utf8')), db = open(), board = local({ db });
    const srv = createApi(db, { tracker: { ...board, labels: async () => ({ team: 'TST', labels: lin.labels }) }, lanes: raw.lanes, repos: raw.adapters.repos, token: 'made-up', log: () => {} }).listen(0, '127.0.0.1');
    await new Promise(res => srv.once('listening', res));
    try {
      const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/filing`, { method: 'POST', headers: { authorization: 'Bearer made-up', 'content-type': 'application/json' }, body: JSON.stringify(plan) });
      return { http: res.status, ...(await res.json()) };
    } finally { srv.close(); db.close?.(); }
  };
  const before = await send();
  assert.notEqual(before.status, 'filed', 'the stream is not open yet');
  await openStream({ name: NAME, config: file, tracker: lin.tracker, run: gh.run, kernel: gh.kernel });
  const after = await send();
  assert.equal(after.status, 'filed', JSON.stringify(after.faults));
  assert.deepEqual(after.faults, []);
});

test('a step that fails is named, the rest still run, and the exit is not ok; a bad name or no owner is refused', async () => {
  const { root, file } = setup(), gh = fakeGithub(root, { protectionFails: true }), lin = fakeLinear();
  const r = await openStream({ name: NAME, config: file, tracker: lin.tracker, run: gh.run, kernel: gh.kernel });
  assert.equal(r.ok, false);
  assert.match(r.rows.find(x => x.step === 'protection').text, /Upgrade to GitHub Pro/);
  assert.equal(r.rows.find(x => x.step === 'config').status, 'done');
  assert.match(openStreamText(r), /not finished: fix each "not done" row and run the same command again/);
  await assert.rejects(openStream({ name: 'a b', config: file }), /give the repository name/);
  const bare = join(root, 'bare.json'); writeFileSync(bare, '{}');
  await assert.rejects(openStream({ name: NAME, config: bare }), /names no GitHub owner/);
});

test('a tracker with no label call, a public repository and a lane by label are each handled', async () => {
  const { root, file } = setup(), gh = fakeGithub(root);
  const r = await openStream({ name: NAME, config: file, tracker: null, run: gh.run, kernel: gh.kernel, isPublic: true, spillproof: { enabled: false } });
  assert.equal(r.rows.find(x => x.step === 'labels').status, 'skipped');
  assert.ok(!JSON.parse(readFileSync(file, 'utf8')).adapters.agent.remoteSlots.repos.includes(NAME), 'a public repository stays off the other machine');
  assert.equal(r.todo.length, 2);
  const byTeam = addToConfig({ lanes: [{ id: 'x', key: 'team', values: ['T'], slots: 1 }, { id: 'rest', catchAll: true, slots: 1 }] }, { name: NAME, id: 'web', slug: SLUG, path: '/x', slots: 2 });
  assert.deepEqual(byTeam.raw.lanes[1], { id: 'web', slots: 2 });
  const joined = addToConfig({ lanes: [{ id: 'web', key: 'repo', values: ['other'], slots: 1 }] }, { name: NAME, id: 'web', slug: SLUG, path: '/x', slots: 1 });
  assert.deepEqual(joined.raw.lanes[0].values, ['other', NAME]);
  assert.throws(() => addToConfig({ adapters: { repos: { [NAME]: { path: '/y', github: 'acme/other' } } } }, { name: NAME, id: NAME, slug: SLUG, path: '/x', slots: 1 }), /already has demo-app/);
});
