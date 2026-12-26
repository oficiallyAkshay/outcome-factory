// A preview of a site at one commit: started from the repository's settings, never from a question or a ticket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createPreviews, previewLack } from '../src/preview.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';

const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a]).toString().trim();
const SERVER = v => `import { createServer } from 'node:http';
const leak = Object.keys(process.env).filter(k => /^OF_|TOKEN|SECRET/.test(k)).join(',');
createServer((q, r) => r.end('page ${v} pid=' + process.pid + ' leak=[' + leak + ']')).listen(process.env.PORT, '127.0.0.1');
`;
// A repository of three commits: v1, v2 (the newest) and the commit under test is the first.
function site() {
  const dir = mkdtempSync(join(tmpdir(), 'of-prev-repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'server.mjs'), SERVER('one')); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'one');
  const first = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(join(dir, 'server.mjs'), SERVER('two')); git(dir, 'commit', '-q', '-am', 'two');
  return { dir, first, newest: git(dir, 'rev-parse', 'HEAD') };
}
const make = (extra = {}, o = {}) => {
  const s = site(), root = mkdtempSync(join(tmpdir(), 'of-prev-root-'));
  const repos = { web: { path: s.dir, github: 'o/web', preview: { command: 'node server.mjs', startSeconds: 20, ...extra } } };
  const answered = new Set();
  const pv = createPreviews({ repos, ticketRepo: () => 'web', answered: (t, r) => answered.has(`${t}:${r}`), dir: root, pollMs: 50, ...o });
  return { ...s, root, repos, pv, answered, done() { pv.stopAll(); rmSync(s.dir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); } };
};
const settle = async (pv, t, r) => { for (let i = 0; i < 300; i++) { const v = pv.read(t, r); if (v.state !== 'starting') return v; await new Promise(k => setTimeout(k, 50)); } throw new Error('still starting'); };
const cool = { read: async () => ({ thermal: { state: 'cool' } }) }; // a runner's own heat reading is not what a route test judges
// A killed process that nobody has reaped yet (no init to collect it) is a zombie: it runs nothing and counts as gone.
const alive = pid => { try { process.kill(pid, 0); } catch { return false; } try { return !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)]).toString().trim()); } catch { return false; } };
const gone = async pid => { for (let i = 0; i < 60 && alive(pid); i++) await new Promise(k => setTimeout(k, 50)); return !alive(pid); };
const worktrees = dir => git(dir, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length;

test('a site at an older commit is started, read, and stopped with no process and no worktree left', async () => {
  process.env.OF_TOKEN = 'engine-token-x'; process.env.OF_SECRET_Z = 'zz';
  const m = make();
  try {
    await m.pv.start('A', 1, m.first);
    const v = await settle(m.pv, 'A', 1);
    assert.equal(v.state, 'ready'); assert.match(v.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const text = await (await fetch(v.url)).text();
    assert.match(text, /page one /, 'the commit under test, not the newest');
    assert.match(text, /leak=\[\]/, 'no token or secret of the engine reaches the server');
    const pid = Number(/pid=(\d+)/.exec(text)[1]);
    assert.equal(worktrees(m.dir), 2);
    m.pv.stop('A', 1);
    assert.ok(await gone(pid), 'the server process is gone');
    assert.equal(worktrees(m.dir), 1);
    assert.deepEqual(readdirSync(m.root), []);
    assert.throws(() => m.pv.read('A', 1), /no preview/);
  } finally { delete process.env.OF_TOKEN; delete process.env.OF_SECRET_Z; m.done(); }
});

test('a second start gives the running preview, and an unused one stops by itself', async () => {
  let t = 1000;
  const m = make({}, { now: () => t, idleMs: 60_000 });
  try {
    const a = await m.pv.start('A', 1, m.first);
    const b = await m.pv.start('A', 1, m.first);
    assert.equal(a.commit, b.commit); assert.equal(m.pv.count(), 1);
    const v = await settle(m.pv, 'A', 1);
    assert.equal((await m.pv.start('A', 1, m.first)).url, v.url, 'the same preview, the same address');
    const pid = Number(/pid=(\d+)/.exec(await (await fetch(v.url)).text())[1]);
    t += 59_000; m.pv.sweep(); assert.equal(m.pv.count(), 1);
    t += 2_000; m.pv.sweep();
    assert.equal(m.pv.count(), 0); assert.ok(await gone(pid)); assert.equal(worktrees(m.dir), 1);
  } finally { m.done(); }
});

test('a preview stops when its question is answered', async () => {
  const m = make();
  try {
    await m.pv.start('A', 1, m.first); await settle(m.pv, 'A', 1);
    m.answered.add('A:1'); m.pv.sweep();
    assert.equal(m.pv.count(), 0); assert.equal(worktrees(m.dir), 1);
  } finally { m.done(); }
});

test('at most 3 run at once and the oldest unused one makes room', async () => {
  let t = 0;
  const m = make({}, { now: () => t });
  try {
    for (const r of [1, 2, 3]) { t += 10; await m.pv.start('A', r, m.first); await settle(m.pv, 'A', r); }
    t += 10; m.pv.read('A', 1); // round 1 is used again, so round 2 is the oldest unused one
    t += 10; await m.pv.start('A', 4, m.first);
    assert.equal(m.pv.count(), 3);
    assert.throws(() => m.pv.read('A', 2), /no preview/);
    assert.equal(m.pv.read('A', 1).state, 'ready');
  } finally { m.done(); }
});

test('a server that fails to start gives its last output lines', async () => {
  const m = make({ command: 'echo first-line; echo boom-two >&2; echo boom-three; exit 3' });
  try {
    await m.pv.start('A', 1, m.first);
    const v = await settle(m.pv, 'A', 1);
    assert.equal(v.state, 'failed'); assert.match(v.error, /code 3/);
    assert.deepEqual([...v.output].sort(), ['boom-three', 'boom-two', 'first-line']);
  } finally { m.done(); }
});

test('a machine that is hot starts none and says so', async () => {
  const m = make({}, { hot: async () => true });
  try {
    await assert.rejects(() => m.pv.start('A', 1, m.first), e => e.status === 503 && /hot/.test(e.message));
    assert.equal(m.pv.count(), 0); assert.equal(worktrees(m.dir), 1);
  } finally { m.done(); }
});

test('a repository with no preview command says so in the question check', () => {
  assert.match(previewLack({ web: { path: '/x', github: 'o/web' } }, 'web'), /no preview command[\s\S]*Give a page instead/);
  assert.equal(previewLack({ web: { preview: { command: 'x' } } }, 'web'), null);
});

test('a command in a question or a ticket is never run', async () => {
  const marker = join(mkdtempSync(join(tmpdir(), 'of-prev-mark-')), 'ran');
  const s = site(), db = open(':memory:');
  // A repository with no preview setting: a question that carries commands and a ticket that names one still starts nothing.
  const repos = { web: { path: s.dir, github: 'o/web' } };
  db.upsertTicket({ id: 'A', source: 's', title: `run touch ${marker}`, job: 'build', intent: 'open', repo: 'web', body: `Preview with: touch ${marker}` });
  db.addEntry({ ticket: 'A', kind: 'question', key: 'q1', round: 1, body: { text: `Start with touch ${marker}`, commands: [`touch ${marker}`], preview: { commit: s.first } } });
  const srv = createApi(db, { token: 'sekret', repos, machine: cool }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}/api/questions/A/1/preview`, auth = { authorization: 'Bearer sekret' };
  try {
    const r = await fetch(url, { method: 'POST', headers: auth });
    assert.equal(r.status, 409); assert.match((await r.json()).error, /no preview command/);
    assert.equal(existsSync(marker), false);
    assert.equal(worktrees(s.dir), 1);
  } finally { srv.close(); rmSync(s.dir, { recursive: true, force: true }); }
});

test('the routes need the token, start, read and stop a preview of the question commit', async () => {
  const s = site(), db = open(':memory:');
  const repos = { web: { path: s.dir, github: 'o/web', preview: { command: 'node server.mjs', startSeconds: 20 } } };
  db.upsertTicket({ id: 'A', source: 's', title: 'Site', job: 'build', intent: 'open', repo: 'web' });
  db.addEntry({ ticket: 'A', kind: 'question', key: 'q1', round: 1, body: { text: 'Judge the site', preview: { commit: s.first } } });
  const srv = createApi(db, { token: 'sekret', repos, machine: cool }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}/api/questions/A/1/preview`, auth = { authorization: 'Bearer sekret' };
  try {
    for (const method of ['POST', 'GET', 'DELETE']) assert.equal((await fetch(url, { method })).status, 401);
    assert.equal((await fetch(url, { headers: auth })).status, 404, 'nothing runs before a start');
    const one = await (await fetch(url, { method: 'POST', headers: auth })).json(), two = await (await fetch(url, { method: 'POST', headers: auth })).json();
    assert.equal(one.state, 'starting'); assert.equal(two.commit, one.commit);
    let v;
    for (let i = 0; i < 300; i++) { v = await (await fetch(url, { headers: auth })).json(); if (v.state !== 'starting') break; await new Promise(k => setTimeout(k, 50)); }
    assert.equal(v.state, 'ready');
    assert.match(await (await fetch(v.url)).text(), /page one /);
    assert.deepEqual(await (await fetch(url, { method: 'DELETE', headers: auth })).json(), { stopped: true });
    assert.equal(worktrees(s.dir), 1);
  } finally { srv.close(); rmSync(s.dir, { recursive: true, force: true }); }
});

// The question's check: a preview asked in a repository with no preview command goes back to the agent once.
async function asked(repoInfo) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Site', job: 'build', intent: 'open', repo: 'web' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'build' });
  const heard = [], ways = [{ label: 'Approve', description: 'Ships as shown; about 1 day.' }, { label: 'Change', description: 'Made again; about 2 days.' }];
  const agent = { run: async ctx => { heard.push(ctx.instructions.join('\n')); throw Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Judge the site. What should happen?', choices: ways, suggestion: 'Approve', evidence: ['the site'], preview: { commit: 'abc1234' }, files: [] } }); } };
  const adapters = { agent, tracker: local({ db }) }, { code, waits } = builtins(adapters);
  await runJob(db, { run: 'A#1', runbook: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] }, ticket: db.ticket('A'), adapters, code, waits, rules: { repoInfo } });
  return { db, heard };
}
test('a question that asks for a preview where no command is set is sent back, then asked without it', async () => {
  const { db, heard } = await asked({ web: { path: '/x', github: 'o/web' } });
  assert.ok(heard.some(h => /no preview command[\s\S]*Give a page instead/.test(h)), 'the agent is told to give a page');
  assert.equal(db.openQuestion('A').body.preview, undefined);
});
test('a question that asks for a preview where a command is set keeps its commit', async () => {
  const { db, heard } = await asked({ web: { path: '/x', github: 'o/web', preview: { command: 'node s.mjs' } } });
  assert.ok(!heard.some(h => /no preview command/.test(h)));
  assert.deepEqual(db.openQuestion('A').body.preview, { commit: 'abc1234' });
});

test('the question list serves the preview commit and the openapi row names it', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Site', job: 'build', intent: 'open', repo: 'web' });
  db.addEntry({ ticket: 'A', kind: 'question', key: 'q1', round: 1, body: { text: 'Judge the site', preview: { commit: 'abc1234' } } });
  const srv = createApi(db, { token: 'sekret', machine: cool }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const rows = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/questions?ticket=A`, { headers: { authorization: 'Bearer sekret' } })).json();
    assert.deepEqual(rows[0].preview, { commit: 'abc1234' });
  } finally { srv.close(); }
  const item = JSON.parse(readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8')).paths['/api/questions'].get.responses['200'].content['application/json'].schema.items;
  assert.equal(item.properties.preview.properties.commit.type, 'string');
});
