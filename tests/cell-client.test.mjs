// The client of a cell's job service (cell/client.mjs) against a stand-in service, and the engine's use of it for cells only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, otherBranchPush } from '../cell/client.mjs';
import { open } from '../src/db.mjs';
import { burstOf, CELL } from '../src/burst.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { runnerVersion } from '../src/sheets.mjs';
import { PLACE, cellRunner, jobSaved, jobState, stopJob } from '../adapters/agent/remote.mjs';
import { assertValid } from '../src/schema.mjs';
import { MASK, mask } from '../src/secrets.mjs';
import { noHooks } from './fixtures/no-hooks.mjs';

noHooks({ before, after });
const EDGE = ['up', 'railway', 'app'].join('.'); // the only host names the client takes; these cells are made up
const TOKEN = ['made', 'up', 'cell', 'token'].join('-');
const tmp = () => mkdtempSync(join(tmpdir(), 'of-cell-client-'));
const until = async (ok, ms = 8000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise(r => setTimeout(r, 20)); return ok(); };

// A stand-in job service. on(method, path, handler(body, req) => [status, json] | 'drop'); every request is kept in `seen`.
async function standIn({ receiver = true } = {}) {
  const routes = [], seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x'), body = raw ? JSON.parse(raw) : null;
      seen.push({ method: req.method, path: url.pathname, query: url.search, body, headers: req.headers });
      const route = routes.find(r => r.method === req.method && r.path.test(url.pathname));
      const out = url.pathname === '/version' ? (receiver ? [200, { cell: 1, accepts: [1, 0], protocol: 1 }] : [404, { ok: false, error: 'not found' }])
        : route ? route.answer(body, req) : [404, { error: 'no such route' }];
      if (out === 'drop') return req.socket.destroy();
      res.writeHead(out[0], { 'content-type': 'application/json', ...out[2] });
      res.end(JSON.stringify(out[1]));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, on: (method, path, answer) => routes.push({ method, path, answer }), close: () => new Promise(r => { server.closeAllConnections(); server.close(r); }) };
}
// A service that takes a job and answers its polls in turn (the last one again and again).
function takes(s, ...polls) {
  let id = null, n = 0;
  s.on('POST', /^\/run$/, body => { id = body.jobId; return [202, { jobId: id, status: 'queued' }]; });
  // As the receiver does: only the steps past the number asked for.
  s.on('GET', /^\/jobs\//, (_, req) => { const p = polls[Math.min(n++, polls.length - 1)], out = typeof p === 'function' ? p(id) : p; if (!Array.isArray(out)) return out; const [code, json] = out, from = Number(new URL(req.url, 'http://x').searchParams.get('steps') ?? 0); return [code, { ...json, ...(json.steps && { steps: json.steps.slice(from) }) }]; });
}
const done = body => id => [200, { jobId: id, ...body }];
const running = steps => id => [202, { jobId: id, status: 'running', ...(steps && { steps }) }];

async function client(s, args = [], { verb = 'run', env = {}, prompt = 'do the work', state = tmp() } = {}) {
  let out = '', err = '';
  const base = verb === 'run' ? ['--kind', 'judgment', '--repo', 'repo-a', '--branch', 'of/a', '--timeout', '10', '--host', s.url] : [];
  const code = await main([verb, ...base, ...args], { env: { CELL_TOKEN: TOKEN, CELL_STATE_DIR: state, ...env }, stdin: async () => prompt, stdout: t => { out += t; }, stderr: t => { err += t; }, sleep: async () => {} });
  assert.ok(!`${out}${err}`.includes(TOKEN), 'the token is never printed');
  return { code, out, err, state };
}
const posts = s => s.seen.filter(r => r.method === 'POST' && r.path === '/run');

test('a job done: the answer on stdout, the job and step lines on stderr, the id remembered for its host', async () => {
  const s = await standIn();
  takes(s, running([{ step: 'queued' }]), running([{ step: 'queued' }, { step: 'running' }]), done({ exitCode: 0, result: 'RESULT: {"status":"done"}', steps: [{ step: 'queued' }, { step: 'running' }, { step: 'done' }] }));
  try {
    const r = await client(s, ['--steps', '--model', 'm1', '--permission-mode', 'acceptEdits', '--caller', 'of:T-1']);
    assert.deepEqual([r.code, r.out], [0, 'RESULT: {"status":"done"}\n']);
    const [{ body, headers }] = posts(s), id = body.jobId;
    assert.match(id, /^[0-9a-f]{12}$/);
    assert.deepEqual([body.repo, body.branch, body.timeoutMin, body.model, body.permissionMode, body.caller, body.detach, body.prompt], ['repo-a', 'of/a', 10, 'm1', 'acceptEdits', 'of:T-1', true, 'do the work']);
    assert.deepEqual([headers.authorization, headers['x-protocol-version']], [`Bearer ${TOKEN}`, '1']);
    assert.match(r.err, new RegExp(`job ${id} is queued`));
    assert.match(r.err, new RegExp(`job ${id} is running`));
    assert.deepEqual(r.err.match(/step \S+/g), ['step queued', 'step running', 'step done'], 'each step once');
    assert.equal(readFileSync(join(r.state, id), 'utf8'), s.url);
    assert.equal(statSync(join(r.state, id)).mode & 0o777, 0o600);
  } finally { await s.close(); }
});

test('an older service (no /version): held polls, steps from the number read, its own job id', async () => {
  const s = await standIn({ receiver: false });
  const polls = [[202, { jobId: 'abcdefabcdef', status: 'running', held: true, steps: ['one'] }], [200, { jobId: 'abcdefabcdef', exitCode: 0, result: 'ok', steps: ['two'] }]];
  s.on('POST', /^\/run$/, () => [202, { jobId: 'abcdefabcdef', status: 'queued' }]);
  s.on('GET', /^\/jobs\//, () => polls.shift());
  try {
    const r = await client(s, ['--steps']);
    assert.deepEqual([r.code, r.out], [0, 'ok\n']);
    assert.deepEqual(s.seen.filter(x => x.path.startsWith('/jobs/')).map(x => x.query), ['?hold=25&steps=0', '?hold=25&steps=1']);
    assert.match(r.err, /step one\n[\s\S]*step two\n/);
  } finally { await s.close(); }
});

test('a failed job, no room, a time limit, a repository not listed: the words and exit codes the engine reads', async () => {
  const cases = [
    [{ exitCode: 1, reason: 'the model call failed' }, 1, /job failed: the model call failed/],
    [{ exitCode: 3, reason: 'no account has room' }, 3, /no lane with room \(no account has room\)/],
    [{ exitCode: 1, reason: 'the job ran past its timeout' }, 1, /job failed: timed out$/m],
  ];
  for (const [body, code, words] of cases) {
    const s = await standIn(); takes(s, done(body));
    try { const r = await client(s); assert.equal(r.code, code, r.err); assert.match(r.err, words); }
    finally { await s.close(); }
  }
  const s = await standIn();
  s.on('POST', /^\/run$/, () => [422, { code: 'repo-not-listed', error: 'repo must be one of repo-b' }]);
  try { const r = await client(s); assert.equal(r.code, 1); assert.match(r.err, /the job service rejected the job: repo must be one of repo-b/); }
  finally { await s.close(); }
  const full = await standIn();
  full.on('POST', /^\/run$/, () => [429, { error: 'the service is at capacity' }, { 'retry-after': '30' }]);
  try { const r = await client(full); assert.equal(r.code, 3); assert.equal(posts(full).length, 4); assert.match(r.err, /at capacity/); }
  finally { await full.close(); }
});

test('a dropped connection: the job is asked for by its id and never sent twice', async () => {
  // The answer of the send is lost: the receiver is asked for the id the client made.
  const s = await standIn();
  let id = null;
  s.on('POST', /^\/run$/, body => { id = body.jobId; return 'drop'; });
  s.on('GET', /^\/jobs\//, () => [200, { jobId: id, exitCode: 0, result: 'ok' }]);
  try { const r = await client(s); assert.deepEqual([r.code, r.out, posts(s).length], [0, 'ok\n', 1]); }
  finally { await s.close(); }
  // It never arrived: not taken.
  const n = await standIn();
  n.on('POST', /^\/run$/, () => 'drop');
  n.on('GET', /^\/jobs\//, () => [404, { error: 'no such job' }]);
  try { const r = await client(n); assert.equal(r.code, 3); assert.equal(posts(n).length, 1); }
  finally { await n.close(); }
  // A poll that drops is asked again; a service that stays silent leaves the job pending.
  const p = await standIn();
  takes(p, 'drop', 'drop', done({ exitCode: 0, result: 'ok' }));
  try { const r = await client(p); assert.deepEqual([r.code, posts(p).length], [0, 1]); }
  finally { await p.close(); }
  const gone = await standIn();
  takes(gone, 'drop');
  try { const r = await client(gone); assert.equal(r.code, 4); assert.match(r.err, /could not be read/); }
  finally { await gone.close(); }
  // An older service makes the id itself: a lost answer is settled.
  const old = await standIn({ receiver: false });
  old.on('POST', /^\/run$/, () => 'drop');
  try { const r = await client(old); assert.equal(r.code, 5); assert.equal(posts(old).length, 1); }
  finally { await old.close(); }
});

test('the private hash list is sent only when asked for, and a job that needs one with none set fails in words', async () => {
  const list = '# spillproof wordlist v2\nabc\n', file = join(tmp(), 'list');
  writeFileSync(file, list);
  const s = await standIn({ receiver: false });
  s.on('POST', /^\/run$/, body => (body.words?.text ? [202, { jobId: 'abcdefabcdef' }] : [409, { ok: false, wordsWanted: true, error: 'differs' }]));
  s.on('GET', /^\/jobs\//, () => [200, { jobId: 'abcdefabcdef', exitCode: 0, result: 'ok' }]);
  try {
    assert.equal((await client(s, [], { env: { CELL_SPILLPROOF_LIST: file } })).code, 0);
    assert.deepEqual(posts(s).map(p => p.body.words.text ?? null), [null, list]);
    const r = await client(s);
    assert.equal(r.code, 1);
    assert.match(r.err, /private hash list.*CELL_SPILLPROOF_LIST/);
  } finally { await s.close(); }
});

test('--address goes in the job beside the short name; a bad one is never sent; without it the job has none', async () => {
  const s = await standIn();
  takes(s, done({ exitCode: 0, result: 'ok' }));
  try {
    assert.equal((await client(s, ['--address', 'acme/repo-a'])).code, 0);
    assert.equal((await client(s)).code, 0);
    assert.deepEqual(posts(s).map(p => [p.body.repo, p.body.address]), [['repo-a', 'acme/repo-a'], ['repo-a', undefined]]);
    for (const bad of ['', 'repo-a', 'acme/..', 'acme/a.git', 'acme/a;id', 'https://github.com/acme/a']) assert.equal((await client(s, ['--address', bad])).code, 2, bad);
    assert.equal(posts(s).length, 2);
  } finally { await s.close(); }
});

test('--version prints cell/VERSION on one line and needs no address, token or network, as the engine asks it', async () => {
  const version = readFileSync(new URL('../cell/VERSION', import.meta.url), 'utf8').trim(), file = fileURLToPath(new URL('../cell/client.mjs', import.meta.url));
  let out = '';
  const no = () => assert.fail('nothing else is read');
  for (const before of [[], ['--at', 'http://127.0.0.1:1', '--keychain', 'svc:me']]) {
    out = '';
    assert.equal(await main([...before, '--version'], { env: {}, fetch: no, keychain: no, stdin: no, stderr: no, stdout: t => { out += t; } }), 0);
    assert.equal(out, `${version}\n`);
  }
  assert.equal(await runnerVersion([process.execPath, file]), version);
});

test('cancel and status go to the host remembered for the id', async () => {
  const s = await standIn();
  takes(s, done({ exitCode: 0, result: 'ok' }));
  s.on('POST', /\/cancel$/, () => [200, { state: 'cancelled' }]);
  try {
    const { state } = await client(s), id = posts(s)[0].body.jobId;
    const c = await client(s, [id], { verb: 'cancel', state });
    assert.deepEqual([c.code, c.out], [0, `job ${id} cancelled: its worker was stopped\n`]);
    assert.equal(s.seen.filter(x => x.path === `/jobs/${id}/cancel`).length, 1);
    assert.equal((await client(s, [id], { verb: 'status', state })).out, `job ${id} is done\n`);
    assert.equal((await client(s, ['000000000000'], { verb: 'cancel', state })).code, 1);
  } finally { await s.close(); }
});

// One cancel (or status) of a job this machine sent, with the answers given.
const JOB = 'abcdefabcdef', COMMIT = '1234567890'.repeat(4);
async function told({ cancel, polls = [[404, { error: 'no such job' }]], verb = 'cancel', env }) {
  const s = await standIn(), state = tmp();
  writeFileSync(join(state, JOB), s.url);
  s.on('POST', /\/cancel$/, () => [200, { jobId: JOB, ...cancel }]);
  let n = 0;
  s.on('GET', /^\/jobs\//, () => polls[Math.min(n++, polls.length - 1)]);
  try { const r = await client(s, [JOB], { verb, state, env }); return { ...r, seen: s.seen, state: jobState(r), saved: jobSaved(r.out) }; }
  finally { await s.close(); }
}

test('cancel and status say what happened to the edits, in the words the engine reads', async () => {
  const kept = [
    [{ saved: COMMIT }, { commit: COMMIT }, /; saved 1234/],
    [{ saved: null, nothing: true }, { nothing: true }, /; nothing to save$/m],
    // Words of a reason that read as a save or a running job are left out.
    [{ saved: null, unsaved: `the push was refused: running the check, not saved ${COMMIT}, nothing to commit, no changes` }, null, /not all its work reached origin: the push was refused: \.\.\. the check/],
  ];
  for (const [body, saved, words] of kept) {
    const all = [await told({ cancel: { state: 'cancelled', ...body } }), await told({ cancel: { state: 'already-done', ...body } }), await told({ verb: 'status', polls: [[200, { jobId: JOB, exitCode: 1, ...body }]] })];
    for (const r of all) { assert.deepEqual([r.code, r.state, r.saved], [0, 'ended', saved], r.out); assert.match(r.out, words); assert.equal(r.seen.length, 1, 'one request'); }
    assert.equal(new Set(all.map(r => r.out.slice(r.out.indexOf(';')))).size, 1, 'the same words each time');
  }
});

test('a cancel answered before the job ended: the status is asked until it has; an older receiver never has a save made up', async () => {
  const wait = [202, { jobId: JOB, status: 'running', held: true }];
  const late = await told({ cancel: { state: 'cancelled' }, polls: [wait, wait, [200, { jobId: JOB, exitCode: 1, state: 'cancelled', saved: COMMIT }]] });
  assert.deepEqual([late.state, late.saved, late.seen.length], ['ended', { commit: COMMIT }, 4]);
  const old = await told({ cancel: { state: 'cancelled' }, polls: [wait, [200, { jobId: JOB, exitCode: 1, state: 'cancelled', reason: "the receiver pushed the job's commits" }]] });
  assert.deepEqual([old.out, old.state, old.saved], [`job ${JOB} cancelled: its worker was stopped\n`, 'ended', null]);
  const oldDone = await told({ cancel: { state: 'already-done' } });
  assert.deepEqual([oldDone.out, oldDone.state, oldDone.saved], [`job ${JOB} was already done; nothing to cancel\n`, 'ended', null]);
  // The engine's wait is short and the job goes on: no end and no save is claimed, and the answer comes inside the wait. The client budgets 5/6 of it; the bound adds room for the start of its process on a busy runner.
  const t0 = Date.now(), on = await told({ cancel: { state: 'cancelled' }, polls: [[202, { jobId: JOB, status: 'running' }]], env: { OF_WAIT_MS: '600' } });
  assert.ok(Date.now() - t0 < 600 + 4000);
  assert.deepEqual([on.code, on.state, on.saved, on.seen[0].query], [0, 'running', null, '?hold=0']);
  const lost = await told({ cancel: { state: 'cancelled' }, polls: ['drop'], env: { OF_WAIT_MS: '600' } });
  assert.deepEqual([lost.code, lost.state, lost.saved], [0, null, null]);
});

test("the engine's stop through this client reads the save, and gives the client its own wait", async () => {
  const s = await standIn(), state = tmp();
  writeFileSync(join(state, JOB), s.url);
  s.on('POST', /\/cancel$/, () => [200, { jobId: JOB, state: 'cancelled', saved: COMMIT }]);
  s.on('GET', /^\/jobs\//, () => [200, { jobId: JOB, exitCode: 1, state: 'cancelled', saved: COMMIT }]);
  const cmd = [process.execPath, fileURLToPath(new URL('../cell/client.mjs', import.meta.url))];
  try {
    const r = await stopJob({ cmd, id: JOB, env: { PATH: process.env.PATH, CELL_TOKEN: TOKEN, CELL_STATE_DIR: state }, waitMs: 12_000 });
    assert.deepEqual([r.answered, r.state, r.saved], [true, 'ended', { commit: COMMIT }]);
    assert.match(s.seen[0].query, /^\?hold=[89]$/);
  } finally { await s.close(); }
});

test('sheet prints the needs fields of a whole sheet, else exits 1 with no line', async () => {
  const sheet = { os: 'linux', repos: ['repo-a'], minutes: 120, browser: false, board: false, rewrite: false, vault: false, build: 'b' };
  const s = await standIn();
  s.on('GET', /^\/sheet$/, () => [200, { ...sheet, extra: 1 }]);
  try { const r = await client(s, ['--host', s.url], { verb: 'sheet' }); assert.deepEqual([r.code, JSON.parse(r.out)], [0, sheet]); }
  finally { await s.close(); }
  const { repos, ...open } = sheet, any = await standIn();
  any.on('GET', /^\/sheet$/, () => [200, open]);
  try { const r = await client(any, ['--host', any.url], { verb: 'sheet' }); assert.deepEqual([r.code, JSON.parse(r.out)], [0, open], 'no list: any address'); }
  finally { await any.close(); }
  const none = await standIn();
  try { const r = await client(none, ['--host', none.url], { verb: 'sheet' }); assert.deepEqual([r.code, r.out], [1, '']); }
  finally { await none.close(); }
});

// Live, 2026-12-28: the command printed only the needs fields, so a Mac that said it reaches the engine and holds the desktop app read
// as a Mac with neither, and 107 tickets in 3 days were refused there with "its check does not report it".
test("sheet also prints what a Mac's sheet adds: engine, app and lacks", async () => {
  const sheet = { os: 'mac', repos: ['repo-a'], minutes: null, browser: true, board: true, rewrite: false, vault: true, build: 'cell-1', engine: false, app: true, lacks: { engine: 'no engine address is set' } };
  const s = await standIn();
  s.on('GET', /^\/sheet$/, () => [200, { ...sheet, extra: 1 }]);
  try { const r = await client(s, ['--host', s.url], { verb: 'sheet' }); assert.deepEqual([r.code, JSON.parse(r.out)], [0, sheet]); }
  finally { await s.close(); }
});

test('the token goes to a cell address only; a bad call and another branch in the brief are refused', async () => {
  const s = await standIn();
  try {
    for (const host of ['https://example.com', 'http://localhost:1', `https://a.${EDGE}.example.com`, `https://a.${EDGE}@example.com`]) {
      assert.equal((await client(s, ['--host', host])).code, 2, host);
    }
    assert.equal((await client(s, ['--secret-env', 'A'])).code, 2);
    assert.equal((await client(s, [], { prompt: 'run `git push origin HEAD:main`' })).code, 2);
    assert.equal((await client(s, [], { env: { CELL_TOKEN: '' } })).code, 3);
    assert.equal(s.seen.length, 0);
  } finally { await s.close(); }
});

// ---- The engine's side -------------------------------------------------------------------------------------------------------
const CELL_TOKEN_REF = { vault: 'Builds', item: 'Cells', field: 'token' };
const RAILWAY = { project: 'p', environment: 'e', service: 's', token: { vault: 'Builds', item: 'Railway', field: 'token' } };

test('settings: cells from the image use this client; burst.cmd wins; with neither nothing is set; cellToken is checked as token is', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const s = burstOf({ railway: { ...RAILWAY, image: { name: 'img' }, cellToken: CELL_TOKEN_REF } }, now);
  assert.equal(s.cmd[0], process.execPath);
  assert.match(s.cmd[1], /cell\/client\.mjs$/);
  assert.deepEqual(s.railway.cellToken, CELL_TOKEN_REF);
  assert.deepEqual(burstOf({ cmd: ['x', 'y'], railway: { ...RAILWAY, image: { name: 'img' } } }, now).cmd, ['x', 'y']);
  assert.equal('cmd' in burstOf({ railway: RAILWAY }, now), false);
  assert.throws(() => burstOf({ cmd: [] }, now), /burst\.cmd/);
  assert.throws(() => burstOf({ railway: { ...RAILWAY, cellToken: { vault: 'Builds' } } }, now), /cellToken must name/);
  assert.doesNotThrow(() => assertValid('config', { adapters: { agent: { burst: { cmd: ['x'], railway: { ...RAILWAY, image: { name: 'img', version: 2 }, cellToken: CELL_TOKEN_REF } } } } }));
});

// A job command that writes down what it was given; with HANG in the brief's ticket it takes the job and never answers.
function world() {
  const root = tmp(), origin = join(root, 'origin.git'), repo = join(root, 'repo'), log = join(root, 'log');
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  writeFileSync(log, '');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'first'); git(repo, 'push', '-q', 'origin', 'HEAD:main');
  const runner = name => {
    const file = join(root, `${name}.mjs`);
    writeFileSync(file, `import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ who: ${JSON.stringify(name)}, argv, token: process.env.CELL_TOKEN ?? null }) + '\\n');
if (argv[0] === 'run') {
  let prompt = ''; for await (const c of process.stdin) prompt += c;
  if (prompt.includes('HANG')) { process.stderr.write('[cell] job abcdef012345 is running\\n'); setInterval(() => {}, 1000); }
  else { process.stderr.write('[cell] step ' + (process.env.CELL_TOKEN ?? 'no token') + '\\n'); process.stdout.write('RESULT: {"status":"done","result":"ok","leftOut":[],"commit":null}\\n'); }
} else process.stdout.write('cancelled\\n');
`);
    return [process.execPath, file];
  };
  const said = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const git2 = async (cmd, args, o) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
  const rig = (where, body = 'Add a file', ref = null, railway = null) => {
    const db = open(':memory:', { now: () => 1e12 }), acts = [], note = db.noteAct;
    db.noteAct = (id, t) => { acts.push(t); note(id, t); };
    db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'Add a file', body });
    assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
    if (where === 'cell') db.kv(`${CELL}cell-1`, JSON.stringify({ ...(ref && { ref }), id: 'cell-1', state: 'up', url: `https://cell-1.${EDGE}`, startedAt: 1, upAt: 1, idleSince: null, run: 'T-1#1' }));
    db.kv(`${PLACE}T-1#1`, where === 'cell' ? 'burst:cell-1' : 'remote');
    const agent = cliAgent({ repo, worktrees: join(root, `wt-${where}-${body.length}`), base: 'origin/main', run: git2, git: git2, output: 'text', timeout: 600, secretVaults: ['Builds'],
      remoteSlots: { cmd: runner('remote'), slots: 1, repos: ['r'] }, burst: { ...(!railway && { cmd: runner('cells') }), railway: { ...RAILWAY, cellToken: CELL_TOKEN_REF, ...railway } } }, { secretReader: async () => TOKEN });
    return { db, agent, acts, go: signal => agent.run({ db, run: 'T-1#1', step: { id: 's1' }, ticket: db.ticket('T-1'), outputs: {}, signal }) };
  };
  return { rig, said };
}

test('a step and a sheet of a cell use the cell command with the token in its environment only; the remote host keeps its own', async () => {
  const w = world(), cell = w.rig('cell'), far = w.rig('remote', 'Add another file');
  await cell.go().catch(() => {});
  await far.go().catch(() => {});
  await cell.agent.sheetAsk(`https://cell-1.${EDGE}`);
  await cell.agent.sheetAsk();
  const calls = w.said().filter(c => c.argv[0] === 'run' || c.argv[0] === 'sheet');
  assert.deepEqual(calls.map(c => [c.who, c.argv[0], c.argv.includes('--host'), c.token]), [['cells', 'run', true, TOKEN], ['remote', 'run', false, null], ['cells', 'sheet', true, TOKEN], ['remote', 'sheet', false, null]]);
  assert.ok(!JSON.stringify(w.said().map(c => c.argv)).includes(TOKEN), 'never an argument');
  assert.ok(cell.acts.some(a => a.includes(MASK)) && !cell.acts.join().includes(TOKEN), 'masked on the card');
  assert.equal(mask(TOKEN), MASK);
});

test('a stop of a step on a cell cancels through the cell command, with the token', async () => {
  const w = world(), cell = w.rig('cell', 'HANG'), stop = new AbortController();
  const going = cell.go(stop.signal).catch(e => e);
  assert.ok(await until(() => cell.acts.some(a => /abcdef012345/.test(a))));
  stop.abort();
  assert.equal((await going).aborted, true);
  assert.ok(await until(() => w.said().some(c => c.argv[0] === 'status')));
  for (const c of w.said().filter(c => c.argv[0] !== 'run')) assert.deepEqual([c.who, c.argv[1], c.token], ['cells', 'abcdef012345', TOKEN]);
});

test('across a change of the settings a cell keeps the command its jobs were sent with: a step, its cancel and its status', async () => {
  const w = world(), old = w.rig('cell', 'HANG', 'a1b2c3d4', { image: { name: 'img', version: 2 } }), stop = new AbortController();
  const going = old.go(stop.signal).catch(e => e);
  assert.ok(await until(() => w.said().some(c => c.argv[0] === 'run')));
  assert.ok(await until(() => old.acts.some(a => /abcdef012345/.test(a))));
  stop.abort();
  await going;
  assert.ok(await until(() => w.said().some(c => c.argv[0] === 'status')));
  assert.ok(w.said().some(c => c.argv[0] === 'cancel'));
  assert.ok(w.said().every(c => c.who === 'remote' && c.token === null), 'a cell from an upload: the remote command, as before the change');
  const far = { cmd: ['far'] }, run = burst => cellRunner({ burst, reader: async () => TOKEN, vaults: ['Builds'] });
  const image = run({ railway: { ...RAILWAY, cellToken: CELL_TOKEN_REF, image: { name: 'img', version: 2 } } }), back = run({ railway: { ...RAILWAY, cellToken: CELL_TOKEN_REF } });
  for (const r of [image, back]) {
    assert.deepEqual([(await r(far, 'a1b2c3d4')).cmd, (await r(far, 'before')).cmd], [['far'], ['far']]);
    for (const version of ['2', '5.2.0']) {
      const mine = await r(far, version);
      assert.match(mine.cmd[1], /cell\/client\.mjs$/, version);
      assert.equal(mine.env.CELL_TOKEN, TOKEN, version);
    }
  }
  assert.deepEqual((await run({ cmd: ['x'], railway: { ...RAILWAY, cellToken: CELL_TOKEN_REF } })(far, 'a1b2c3d4')).cmd, ['x'], 'a command of the owner serves every cell');
});

test('a cell token from the Keychain: read once through the runner, masked, given to the command only as CELL_TOKEN', async () => {
  const ref = { keychain: { service: 'made-up-service', account: 'made-up-account' } };
  const burst = { cmd: ['x'], railway: { ...RAILWAY, cellToken: ref } }, asked = [];
  assert.deepEqual(burstOf(burst, 0).railway.cellToken, ref);
  assert.doesNotThrow(() => assertValid('config', { adapters: { agent: { burst } } }));
  assert.throws(() => burstOf({ railway: { ...RAILWAY, cellToken: { keychain: { service: 's' } } } }, 0), /cellToken must name/);
  const secret = ['made', 'up', 'keychain', 'token'].join('-');
  const run = cellRunner({ burst, reader: async () => assert.fail('the vault is not read'), keychainRun: async (cmd, args) => { asked.push([cmd, ...args]); return `${secret}\n`; } });
  const a = await run({ cmd: ['far'] }), b = await run({ cmd: ['far'] });
  assert.deepEqual(asked, [['/usr/bin/security', 'find-generic-password', '-s', 'made-up-service', '-a', 'made-up-account', '-w']]);
  assert.deepEqual([a.cmd, a.env.CELL_TOKEN, b.env.CELL_TOKEN, mask(secret), process.env.CELL_TOKEN], [['x'], secret, secret, MASK, undefined]);
});

test('a fixed machine: --at and the Keychain token serve every verb; no other plain http address is taken', async () => {
  const s = await standIn();
  s.on('GET', /^\/repos$/, (_, req) => req.headers.authorization === `Bearer ${TOKEN}` ? [200, { repos: ['a', 'b'] }] : [401, { error: 'unauthorized' }]);
  const call = async (argv, tailnet) => { let out = ''; const code = await main(argv, { env: { CELL_STATE_DIR: tmp() }, keychain: n => (n === 'svc:me' ? TOKEN : ''), ...(tailnet && { tailnet }), stdin: async () => 'x', stdout: t => { out += t; }, stderr: () => {}, fetch: (u, o) => fetch(u.replace(/^http:\/\/mac\.invalid:1/, s.url), o) }); return [code, out]; };
  try {
    assert.deepEqual(await call(['--at', s.url, '--keychain', 'svc:me', 'repos']), [0, 'a\nb\n']);
    assert.deepEqual(await call(['--at', 'http://mac.invalid:1', '--keychain', 'svc:me', 'repos'], /^http:\/\/mac\.invalid:1$/), [0, 'a\nb\n']);
    assert.equal((await call(['--keychain', 'svc:me', 'repos', '--host', 'http://mac.invalid:1'], /^http:\/\/mac\.invalid:1$/))[0], 2, 'only as the fixed machine');
    for (const at of ['http://192.0.2.4:1', 'http://100.128.0.1:1', 'http://example.com:1']) assert.equal((await call(['--at', at, '--keychain', 'svc:me', 'repos']))[0], 2, at);
  } finally { await s.close(); }
});

test('a push command whose code span closes on its own line names the job branch, not one with a backtick', () => {
	for (const end of ['`', '`.', '`,']) assert.equal(otherBranchPush(`Save the work with \`git add -A &&\ngit push origin HEAD:of/b-1${end}`, 'of/b-1'), null, end);
	assert.match(otherBranchPush('git push origin HEAD:of/b-2`', 'of/b-1'), /push to branch of\/b-2, but/);
});

test('the session a job goes on in is sent beside the whole prompt, and the answer names the session it ran in', async () => {
  const s = await standIn(), dir = tmp(), file = join(dir, 'session.json'), session = { id: 'aaaaaaaa-0000-4000-8000-000000000001', prompt: 'the faults' };
  takes(s, done({ exitCode: 0, result: 'ok', session: { id: session.id, resumed: true } }));
  try {
    writeFileSync(file, JSON.stringify(session));
    const r = await client(s, ['--session', file]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual([posts(s)[0].body.prompt, posts(s)[0].body.session], ['do the work', session]);
    assert.match(r.err, /^\[cell\] session \{"id":"aaaaaaaa-0000-4000-8000-000000000001","resumed":true\}$/m);
    writeFileSync(file, 'no json');
    assert.equal((await client(s, ['--session', file])).code, 2);
    assert.equal(posts(s).length, 1);
  } finally { await s.close(); }
});

// Live, 2026-12-30: a job sent while the service stopped slept for the whole time limit of its jobs, and one was never taken.
test('a job sent while the service stops asks again within 30 seconds, for longer than three tries, and starts once the service takes it', async () => {
  const s = await standIn();
  let n = 0;
  s.on('POST', /^\/run$/, body => (++n <= 6 ? [503, { draining: true, error: 'restarting' }, { 'retry-after': '7200' }] : [202, { jobId: body.jobId, status: 'queued' }]));
  s.on('GET', /^\/jobs\//, (_, req) => [200, { jobId: new URL(req.url, 'http://x').pathname.split('/')[2], exitCode: 0, result: 'ok' }]);
  const slept = [];
  let out = '';
  try {
    const code = await main(['run', '--kind', 'judgment', '--repo', 'repo-a', '--branch', 'of/a', '--timeout', '120', '--host', s.url], { env: { CELL_TOKEN: TOKEN, CELL_STATE_DIR: tmp() }, stdin: async () => 'work', stdout: t => { out += t; }, stderr: () => {}, sleep: async ms => { slept.push(ms); } });
    assert.deepEqual([code, out, posts(s).length], [0, 'ok\n', 7]);
    assert.deepEqual(slept.slice(0, 6), Array(6).fill(30_000), 'never the 7200 s the service named');
  } finally { await s.close(); }
  // A stop that outlasts the wait ends as not taken.
  const long = await standIn();
  long.on('POST', /^\/run$/, () => [503, { draining: true }, { 'retry-after': '30' }]);
  let t = 0;
  try {
    const code = await main(['run', '--kind', 'judgment', '--repo', 'repo-a', '--branch', 'of/a', '--timeout', '10', '--host', long.url], { env: { CELL_TOKEN: TOKEN, CELL_STATE_DIR: tmp() }, stdin: async () => 'work', stdout: () => {}, stderr: () => {}, now: () => t, sleep: async ms => { t += ms; } });
    assert.equal(code, 3);
    assert.ok(posts(long).length > 10);
  } finally { await long.close(); }
});
