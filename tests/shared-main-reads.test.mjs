// What many runs ask about one main is asked of GitHub once (adapters/github.mjs commitOf and the reads marked `shared`,
// src/github-kernel.mjs): a commit's files are kept in the database, a fact about main is shared for a minute, a page of main with no
// run of the required check is kept for its newest commit, and the read before a merge takes nothing that was kept. After a restart
// the waits that are over go on spread over time (src/controller.mjs spreadRestart).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { github } from '../adapters/github.mjs';
import { createKernel, SHARE_MS } from '../src/github-kernel.mjs';
import { serveKernel, socketPathFor } from '../src/github-kernel-socket.mjs';
import { keptFacts } from '../src/kept-facts.mjs';
import { createController } from '../src/controller.mjs';
import { time } from '../src/until.mjs';

const child = fileURLToPath(new URL('./fixtures/main-read.mjs', import.meta.url));
const ask = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', child, ...args])).stdout);
const hex = n => n.toString(16).padStart(40, '0');
const reply = body => `HTTP/2.0 200 X\n\n${JSON.stringify(body)}`;
const folder = t => { const dir = mkdtempSync(join(tmpdir(), 'of-shared-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };

test('20 pull requests over 30 main commits in separate processes read the files of each commit once', async t => {
  const dir = folder(t), file = join(dir, 'work.db'), socket = socketPathFor(file), asked = [];
  open(file).close();
  const commits = Array.from({ length: 30 }, (_, i) => ({ sha: hex(i + 1), commit: { message: `change ${i} (#${100 + i})` } }));
  const run = async (_cmd, args) => {
    const path = args.find(a => a.startsWith('repos/'));
    asked.push(path);
    if (/\/pulls\/\d+$/.test(path)) return reply({ number: 1, state: 'open', head: { sha: hex(1000 + Number(path.split('/').pop())) }, base: { ref: 'main' } });
    if (/\/files\?/.test(path)) return reply([{ filename: 'a.js' }]);
    if (/\/compare\//.test(path)) return reply({ files: [{ filename: 'a.js' }], commits });
    // Only the oldest commit holds the shared file, so every commit is looked at.
    return reply({ files: [{ filename: path.endsWith(hex(1)) ? 'a.js' : 'other.js', patch: 'x' }], commit: { message: 'change 0 (#100)' } });
  };
  // Two engines in turn, each with its own kernel and nothing kept but the database.
  for (const half of [0, 1]) {
    const served = await serveKernel(createKernel({ run, log: () => {} }), socket);
    const got = await Promise.all(Array.from({ length: 10 }, (_, i) => ask(socket, file, String(half * 10 + i + 1))));
    await served.close();
    assert.deepEqual(got, Array(10).fill({ file: 'a.js', pr: 100 }));
  }
  const reads = asked.filter(p => /\/commits\/[0-9a-f]{40}$/.test(p));
  assert.equal(reads.length, 30);
  assert.equal(new Set(reads).size, 30);
});

test('a commit is kept with its file names and message only, and an old one is dropped', () => {
  let now = 1_000_000_000_000;
  const db = open(':memory:', { now: () => now });
  db.keepCommitFiles('O/R', hex(1), { files: [{ filename: 'a' }], message: 'm' });
  assert.deepEqual(db.commitFiles('o/r', hex(1)), { files: [{ filename: 'a' }], message: 'm' });
  now += 31 * 86_400_000;
  db.keepCommitFiles('o/r', hex(2), { files: [], message: '' });
  assert.equal(db.commitFiles('o/r', hex(1)), null);
});

test('two processes that ask the same main fact in one minute make one call; a later one, a fresh one and one after a write ask again', async t => {
  const dir = folder(t), socket = socketPathFor(join(dir, 'work.db'));
  let now = 1_000_000_000_000, calls = 0;
  const kernel = createKernel({ run: async () => { calls++; await new Promise(ok => setTimeout(ok, 200)); return reply({ archived: false }); }, now: () => now, log: () => {} });
  const served = await serveKernel(kernel, socket);
  t.after(() => served.close());
  assert.deepEqual(await Promise.all([ask(socket, '-', 'archived'), ask(socket, '-', 'archived')]), [false, false]);
  assert.equal(calls, 1, 'two that ask together');
  now += SHARE_MS - 1;
  await ask(socket, '-', 'archived');
  assert.equal(calls, 1, 'one that asks within the minute');
  now += 2;
  await ask(socket, '-', 'archived');
  assert.equal(calls, 2);
  await kernel.get('repos/o/r', { shared: true, fresh: true });
  assert.equal(calls, 3, 'fresh takes nothing kept');
  await kernel.gh(['api', '-X', 'DELETE', 'repos/o/r/git/refs/heads/x']);
  await kernel.get('repos/o/r', { shared: true });
  assert.equal(calls, 5);
});

test('the read before a merge is never from what was kept', async () => {
  const head = hex(7), seen = [];
  let conclusion = 'success';
  const run = async (cmd, args) => {
    if (cmd === 'git') return args[0] === 'rev-parse' ? `${head}\n` : '';
    const path = args.find(a => a.startsWith('repos/'));
    if (/\/pulls\/7$/.test(path)) return reply({ number: 7, state: 'open', title: 't', head: { sha: head, ref: 'b', repo: { full_name: 'o/r' } }, base: { ref: 'main', repo: { full_name: 'o/r' } }, changed_files: 1, mergeable: true, mergeable_state: 'clean' });
    if (path.includes('/check-runs')) return reply({ check_runs: [{ id: 1, name: 'gate', status: 'completed', conclusion: path.includes(head) ? conclusion : 'success' }] });
    if (path.includes('/status?')) return reply([]);
    return reply(path === 'repos/o/r' ? { default_branch: 'main' } : []);
  };
  const real = createKernel({ run, log: () => {} });
  const kernel = { gh: (args, o) => { seen.push({ path: args.find(a => a.startsWith('repos/')), o }); return real.gh(args, o); } };
  const hub = github({ repo: 'o/r', requiredCheck: 'gate', run, kernel });
  await hub.pr(7);
  conclusion = 'failure';
  seen.length = 0;
  await assert.rejects(hub.merge(7, { method: 'squash' }), /checks of .* are/);
  const own = seen.filter(c => c.path && (/\/pulls\/7$/.test(c.path) || c.path.includes(head)));
  assert.ok(own.some(c => c.path.includes('/check-runs')) && own.some(c => c.path.endsWith('/pulls/7')));
  assert.ok(own.every(c => c.o.fresh && !c.o.shared), 'the head and its checks are read fresh');
});

test('a page of main with no run of the required check is kept for its newest commit until main moves', async () => {
  let tip = 1;
  const asked = [], old = new Date(Date.now() - 60_000).toISOString();
  const run = async (_cmd, args) => {
    const path = args.find(a => a.startsWith('repos/'));
    asked.push(path);
    if (path.includes('/check-runs')) return reply({ check_runs: [] });
    return reply(path === 'repos/o/r' ? { default_branch: 'main' } : Array.from({ length: 20 }, (_, i) => ({ sha: hex(tip * 100 + i), commit: { committer: { date: old } } })));
  };
  const hub = github({ repo: 'o/r', requiredCheck: 'gate', run, kernel: createKernel({ run, log: () => {} }), facts: keptFacts() });
  const checks = () => asked.filter(p => p.includes('/check-runs')).length;
  assert.equal(await hub.mainRun(), null);
  assert.equal(checks(), 20);
  assert.equal(await hub.mainRun(), null);
  assert.equal(checks(), 20, 'the same newest commit: nothing is asked again');
  await hub.mainRun({ live: hex(100) });
  assert.equal(checks(), 40, 'an event that names a commit reads');
  tip = 2;
  await hub.mainRun();
  assert.equal(checks(), 60, 'main moved');
});

test('40 runs whose waits are over when the engine starts do not all go on in the same minute, and a restart does not push them back', async () => {
  let now = 1_000_000_000_000;
  const db = open(':memory:', { now: () => now }), ran = new Map();
  const code = { go: ({ run }) => { ran.set(run, now); return true; } };
  const runbooks = { one: { id: 'one', steps: [{ id: 'go', kind: 'code', run: 'go' }] } };
  const engine = () => createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 100 }], slots: 100, runbooks, code, waits: {}, adapters: {} });
  for (let i = 0; i < 40; i++) {
    db.upsertTicket({ id: `A-${i}`, source: 'test', job: 'one', outcome: `A-${i}`, intent: 'open', repo: 'rr' });
    db.startRun({ id: `A-${i}#1`, ticket: `A-${i}`, job: 'one' });
    db.setStep(`A-${i}#1`, 'go', 'waiting', { kind: 'transient', retryAt: now - 1000, error: 'x', until: time(now - 1000) });
    db.moveRun(`A-${i}#1`, ['running'], 'waiting');
  }
  const turns = async (c, n) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); now += 30_000; } };
  await turns(engine(), 6);
  const before = ran.size;
  assert.ok(before < 40, `${before} ran in the first three minutes`);
  await turns(engine(), 18);
  assert.equal(ran.size, 40);
  assert.ok(new Set([...ran.values()].map(at => Math.floor(at / 60_000))).size >= 6);
  assert.ok(Math.max(...ran.values()) <= 1_000_000_000_000 + 11 * 60_000);
});
