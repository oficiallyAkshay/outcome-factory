// A question can name an HTML page: the engine keeps it with every local file it uses and serves it from an origin of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { createApi } from '../src/api.mjs';
import { rangeOf } from '../src/pages.mjs';
import { local } from '../adapters/tracker/local.mjs';

const WAYS = [{ label: 'Approve the design', description: 'The page ships as shown; about 1 day of work.' }, { label: 'Ask for changes', description: 'The page is made again; about 2 days.' }];
const VIDEO = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
const put = (dir, path, data) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), data); };
const make = dir => {
  put(dir, 'site/index.html', '<link rel="stylesheet" href="style.css"><img src="../shared/logo.png"><video src="media/clip.mp4" poster=\'../shared/logo.png\'></video><a href="other.html#top">next</a><a href="https://example.com/x">out</a><script>window.token = document.cookie</script>');
  put(dir, 'site/style.css', 'body { background: url("bg.png") }');
  put(dir, 'site/bg.png', 'bg');
  put(dir, 'site/other.html', '<img src="../shared/logo.png"><p>second</p>');
  put(dir, 'site/media/clip.mp4', VIDEO);
  put(dir, 'shared/logo.png', 'logo');
};
const blocked = (page, q = {}) => { throw Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Judge the page. What should happen?', choices: WAYS, suggestion: WAYS[0].label, evidence: ['the page'], page, files: [], ...q } }); };
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
async function build(agentRun, base = null) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Design', job: 'build', intent: 'open' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'build' });
  const root = mkdtempSync(join(tmpdir(), 'of-page-')), dir = join(root, base ?? 'tree'), heard = [];
  mkdirSync(dir, { recursive: true });
  const agent = { dir: async () => dir, run: async ctx => { heard.push(ctx.instructions.join('\n')); return agentRun({ dir, root, n: heard.length }); } };
  const adapters = { agent, tracker: local({ db }) };
  const { code, waits } = builtins(adapters);
  const result = await runJob(db, { run: 'A#1', runbook: BUILD, ticket: db.ticket('A'), adapters, code, waits });
  return { db, dir, root, heard, result };
}
const serve = async db => {
  const srv = createApi(db, { token: 'sekret' }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { srv, port: srv.address().port };
};
// A request for a host name, as a browser sends it: the Host header is the name, the connection goes to the loopback address.
const get = (port, host, path, headers = {}, method = 'GET') => new Promise((ok, no) => {
  const r = request({ host: '127.0.0.1', port, path, method, headers: { host, ...headers } }, res => { const b = []; res.on('data', c => b.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(b) })); });
  r.on('error', no); r.end();
});
const hostOf = (page, port) => `${page.id}.page.localhost:${port}`;

test('a page with a video, a picture through ../ and a second page is read back after the worktree is removed', async () => {
  const { db, root } = await build(({ dir }) => { make(dir); blocked({ path: 'site/index.html', title: 'The design' }); });
  rmSync(root, { recursive: true, force: true });
  const { page } = db.openQuestion('A').body;
  assert.equal(page.title, 'The design');
  assert.deepEqual(Object.keys(page.files).sort(), ['shared/logo.png', 'site/bg.png', 'site/index.html', 'site/media/clip.mp4', 'site/other.html', 'site/style.css']);
  const { srv, port } = await serve(db);
  try {
    const host = hostOf(page, port);
    const index = await get(port, host, '/site/index.html');
    assert.equal(index.status, 200);
    assert.match(index.headers['content-type'], /^text\/html/);
    assert.equal((await get(port, host, '/shared/logo.png')).body.toString(), 'logo');
    assert.deepEqual((await get(port, host, '/site/media/clip.mp4')).body, VIDEO);
    assert.match((await get(port, host, '/site/other.html')).body.toString(), /second/);
    assert.equal((await get(port, host, '/site/bg.png')).body.toString(), 'bg');
    assert.equal((await get(port, host, '/site/none.png')).status, 404);
    const open = await (await fetch(`http://127.0.0.1:${port}/api/questions/A/1/page`, { headers: { authorization: 'Bearer sekret' } })).json();
    assert.equal(open.url, `http://${host}/site/index.html`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/questions/A/1/page`)).status, 401, 'the address is given only to someone who may open the engine');
  } finally { srv.close(); }
});

test('a page of a build that ran on another machine (its files come home under .report/) is kept the same', async () => {
  const { db, root } = await build(({ dir }) => { put(dir, '.report/page/index.html', '<video src="v.mp4"></video><img src="../shot.png">'); put(dir, '.report/page/v.mp4', VIDEO); put(dir, '.report/shot.png', 'shot'); blocked({ path: '.report/page/index.html', title: 'Remote' }); });
  rmSync(root, { recursive: true, force: true });
  const { page } = db.openQuestion('A').body;
  const { srv, port } = await serve(db);
  try {
    assert.equal((await get(port, hostOf(page, port), '/.report/shot.png')).body.toString(), 'shot');
    assert.deepEqual((await get(port, hostOf(page, port), '/.report/page/v.mp4')).body, VIDEO);
  } finally { srv.close(); }
});

test('a script in the page cannot read the engine token or call its API', async () => {
  const { db } = await build(({ dir }) => { make(dir); blocked({ path: 'site/index.html', title: 'T' }); });
  const { srv, port } = await serve(db);
  try {
    const host = hostOf(db.openQuestion('A').body.page, port), origin = `http://${host}`;
    // Its own origin never answers an API path or the engine's web page: only the files of the page.
    assert.equal((await get(port, host, '/api/tickets', { authorization: 'Bearer sekret' })).status, 404);
    const csp = (await get(port, host, '/site/index.html')).headers['content-security-policy'];
    assert.match(csp, /connect-src 'self'/, 'the browser lets the script reach nothing but its own files');
    // The engine answers a request from that origin with no leave to read it, and refuses its writes and its token-less reads.
    const api = await get(port, `127.0.0.1:${port}`, '/api/tickets', { origin });
    assert.equal(api.status, 401);
    assert.equal(api.headers['access-control-allow-origin'], undefined);
    assert.equal((await get(port, `127.0.0.1:${port}`, '/api/tickets/A/attachments', { origin, authorization: 'Bearer sekret' }, 'POST')).status, 403);
    // A request that came through a proxy, or to the page name from another address, is refused.
    assert.equal((await get(port, host, '/site/index.html', { 'x-forwarded-for': 'a-client' })).status, 403);
  } finally { srv.close(); }
});

test('a range request on a video is answered with 206', async () => {
  const { db } = await build(({ dir }) => { make(dir); blocked({ path: 'site/index.html', title: 'T' }); });
  const { srv, port } = await serve(db);
  try {
    const host = hostOf(db.openQuestion('A').body.page, port);
    const r = await get(port, host, '/site/media/clip.mp4', { range: 'bytes=10-19' });
    assert.equal(r.status, 206);
    assert.equal(r.headers['content-range'], 'bytes 10-19/1000');
    assert.deepEqual(r.body, VIDEO.subarray(10, 20));
    assert.equal((await get(port, host, '/site/media/clip.mp4', { range: 'bytes=990-' })).headers['content-range'], 'bytes 990-999/1000');
    assert.equal((await get(port, host, '/site/media/clip.mp4', { range: 'bytes=5000-' })).status, 416);
    assert.equal((await get(port, host, '/site/media/clip.mp4')).headers['accept-ranges'], 'bytes');
  } finally { srv.close(); }
  assert.deepEqual(rangeOf('bytes=-100', 1000), { start: 900, end: 999 });
});

test('a missing file and a path outside the worktree go back to the agent once, by name', async () => {
  const gone = await build(({ dir, n }) => {
    if (n === 1) { put(dir, 'p/index.html', '<img src="missing.png"><img src="../../../outside.png">'); blocked({ path: 'p/index.html', title: 'T' }); }
    put(dir, 'p/index.html', '<img src="ok.png">'); put(dir, 'p/ok.png', 'ok'); blocked({ path: 'p/index.html', title: 'T' });
  }, 'a/b/tree');
  assert.equal(gone.heard.length, 2, 'sent back once');
  assert.match(gone.heard[1], /files that are not there: p\/missing\.png/);
  assert.match(gone.heard[1], /outside your folder: [^;]*outside\.png/);
  assert.deepEqual(Object.keys(gone.db.openQuestion('A').body.page.files).sort(), ['p/index.html', 'p/ok.png']);
  const big = await build(({ dir }) => { put(dir, 'p/index.html', '<img src="a.png">'); put(dir, 'p/a.png', Buffer.alloc(200)); blocked({ path: 'p/index.html', title: 'T' }); });
  assert.equal(big.db.openQuestion('A').body.page.count, 2);
});

test('every read of the question gives the app the page address, and the tracker comment holds it', async () => {
  const { db } = await build(({ dir }) => { make(dir); blocked({ path: 'site/index.html', title: 'The design' }); });
  const { page } = db.openQuestion('A').body;
  assert.equal(page.url, undefined, 'the address is never stored');
  const { srv, port } = await serve(db);
  try {
    for (const state of ['open', 'all']) {
      const rows = await (await fetch(`http://127.0.0.1:${port}/api/questions?state=${state}`, { headers: { authorization: 'Bearer sekret' } })).json();
      assert.equal(rows[0].page.url, `http://${page.id}.page.localhost:${port}/site/index.html`);
    }
  } finally { srv.close(); }
  const { srv: s2, port: p2 } = await serve(db);
  try {
    const t = await (await fetch(`http://127.0.0.1:${p2}/api/tickets/A`, { headers: { authorization: 'Bearer sekret' } })).json();
    const q = t.entries.find(e => e.kind === 'question');
    assert.equal(q.body.page.url, `http://${page.id}.page.localhost:${p2}/site/index.html`, 'the ticket read gives the address too');
    assert.equal(db.openQuestion('A').body.page.url, undefined, 'and still never stores it');
  } finally { s2.close(); }
  const posted = [];
  const { post, ask } = await import('../src/questions.mjs');
  const db2 = open(':memory:');
  db2.upsertTicket({ id: 'B', source: 's', title: 'T', job: 'build', intent: 'open' });
  const round = ask(db2, 'B', { text: 'Judge the page. What should happen?', choices: WAYS, suggestion: WAYS[0].label, evidence: ['x'], page, need: { kind: 'ticket' } });
  await post(db2, 'B', round, { tracker: { comment: async (_t, text) => { posted.push(text); } } }, { base: 'http://127.0.0.1:4100' });
  assert.match(posted[0], new RegExp(`Page: http://${page.id}\\.page\\.localhost:4100/site/index\\.html`));
  const other = [];
  const db3 = open(':memory:');
  db3.upsertTicket({ id: 'C', source: 's', title: 'T', job: 'build', intent: 'open' });
  const r3 = ask(db3, 'C', { text: 'Judge the page. What should happen?', choices: WAYS, suggestion: WAYS[0].label, evidence: ['x'], page, need: { kind: 'ticket' } });
  await post(db3, 'C', r3, { tracker: { comment: async (_t, text) => { other.push(text); } } }, { base: 'https://engine.example.org' });
  assert.doesNotMatch(other[0], /Page:/);
});
