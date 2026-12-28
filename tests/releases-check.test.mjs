// `outcome-factory releases check --shipped`: each part of the count on stored GitHub answers (src/releases-check.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shippedCount, shipped, KEY } from '../src/releases-check.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sha = n => String(n).padStart(40, '0');
const NOW = Date.parse('2026-12-24T12:00:00Z');
const ago = min => new Date(NOW - min * 60_000).toISOString();
const R = 'repos/o/r/';

// main, newest first: sha(9) ... sha(1). A release: tag, commit number, minutes ago. A gate run: commit number, minutes since it ended.
function world({ failed = [], main = [9, 8, 7, 6, 5, 4, 3, 2, 1], releases = [], runs = [], files = {}, workflow = 'run: node scripts/release-scope.mjs' } = {}) {
  const rel = releases.map(([tag, c, min]) => ({ tag_name: tag, draft: false, target_commitish: sha(c), published_at: ago(min) }));
  const gate = runs.map(([c, min]) => ({ head_sha: sha(c), updated_at: ago(min) }));
  const asked = [];
  const read = async path => {
    asked.push(path);
    if (path.startsWith(`${R}releases?`)) return /page=1$/.test(path) ? rel : [];
    if (path.startsWith(`${R}commits?`)) return /page=1$/.test(path) ? main.map(c => ({ sha: sha(c) })) : [];
    if (path.startsWith(`${R}actions/workflows/gate.yml/runs?`)) return { workflow_runs: /page=1$/.test(path) ? gate : [] };
    if (path.startsWith(`${R}actions/workflows/release.yml/runs?`)) return { workflow_runs: failed.map(min => ({ updated_at: ago(min) })) };
    const m = /compare\/(\d+)\.\.\.(\d+)$/.exec(path);
    if (m) return { files: (files[`${Number(m[1])}-${Number(m[2])}`] ?? []).map(filename => ({ filename })) };
    throw new Error(`unexpected read ${path}`);
  };
  return { read, text: async () => workflow, asked, now: NOW, repo: 'o/r' };
}
const count = w => shippedCount(w);

test('a clean day counts 0: every judged gate run is held by a release', async () => {
  const w = world({ releases: [['v0.2.0', 6, 300], ['v0.1.0', 3, 600]], runs: [[6, 290], [5, 200], [4, 100], [3, 590]] });
  assert.equal(await count(w), 0);
  assert.ok(!w.asked.some(p => p.includes('/compare/')), 'a run behind the newest release is never compared');
});

test('a passed commit ahead of the newest release that differs in an engine file counts 1; tests and notes count 0', async () => {
  const runs = [[8, 200]];
  const base = { releases: [['v0.2.0', 6, 300]], runs: [[6, 290], ...runs] };
  assert.equal(await count(world({ ...base, files: { '6-8': ['src/db.mjs'] } })), 1);
  for (const f of ['bin/of.mjs', 'adapters/github.mjs', 'template/x.md', 'schemas/a.json', 'package.json']) assert.equal(await count(world({ ...base, files: { '6-8': [f] } })), 1, f);
  assert.equal(await count(world({ ...base, files: { '6-8': ['tests/a.test.mjs', 'docs/a.md', 'scripts/other.mjs'] } })), 0);
});

test('a gate run that ended less than 45 minutes ago, or more than 24 hours ago, is not judged', async () => {
  const files = { '6-8': ['src/db.mjs'] };
  const rel = [['v0.2.0', 6, 300]];
  assert.equal(await count(world({ releases: rel, runs: [[6, 290], [8, 30]], files })), 0, 'too new: the release may still be coming');
  assert.equal(await count(world({ releases: rel, runs: [[6, 290], [8, 1500]], files })), 0, 'older than a day');
});

test('the release in force when a run ended is the one it is compared with', async () => {
  // Run 8 ended 200 minutes ago: only v0.1.0 (published 600 minutes ago) existed 20 minutes after it, so v0.2.0 does not count.
  const w = world({ releases: [['v0.2.0', 9, 100], ['v0.1.0', 5, 600]], runs: [[9, 95], [8, 200], [5, 590]], files: { '5-8': ['src/a.mjs'] } });
  assert.equal(await count(w), 1);
  assert.ok(w.asked.some(p => p.endsWith(`${sha(5)}...${sha(8)}`)));
});

test('a release of the last day with no passed gate, off main, or not ahead of the one before counts 1 each', async () => {
  const gates = [[6, 290], [3, 600]];
  assert.equal(await count(world({ releases: [['v0.2.0', 6, 300]], runs: [[3, 290]] })), 1, 'no passed gate on its commit');
  assert.equal(await count(world({ releases: [['v0.2.0', 77, 300]], runs: [[77, 290]] })), 1, 'its commit is not on main');
  assert.equal(await count(world({ releases: [['v0.2.0', 3, 300], ['v0.1.0', 6, 600]], runs: gates })), 1, 'v0.2.0 is behind v0.1.0');
  assert.equal(await count(world({ releases: [['v0.2.0', 6, 300], ['v0.1.0', 3, 600]], runs: gates })), 0);
  assert.equal(await count(world({ releases: [['v0.2.0', 6, 3000]], runs: [[3, 290]] })), 0, 'a release older than a day is not judged');
});

test('a draft and a tag that is not a version are left out, and the newest release is by version number', async () => {
  const w = world({ releases: [['v0.10.0', 6, 300], ['v0.9.0', 3, 600], ['app', 9, 10], ['page-1', 8, 10]], runs: [[6, 290], [3, 590]] });
  w.read = (r => async p => { const x = await r(p); return p.startsWith(`${R}releases?`) && Array.isArray(x) ? [...x, { tag_name: 'v9.9.9', draft: true, target_commitish: sha(9), published_at: ago(1) }] : x; })(w.read);
  assert.equal(await count(w), 0);
});

test('no gate run old enough to judge counts 1, and a workflow without the scope script counts 1', async () => {
  assert.equal(await count(world({ releases: [['v0.1.0', 6, 300]], runs: [[6, 10]] })), 1);
  assert.equal(await count(world({ releases: [['v0.1.0', 6, 300]], runs: [[6, 290]], workflow: 'run: git diff HEAD^ HEAD' })), 1);
  assert.equal(await count(world({ releases: [['v0.1.0', 6, 300]], runs: [[6, 10]], workflow: 'x' })), 2);
});

test('no release, or a release with no commit, cannot be counted and throws', async () => {
  await assert.rejects(count(world({ releases: [] })), /no release/);
  const w = world({ releases: [['v0.1.0', 6, 300]] });
  const r = w.read; w.read = async p => { const x = await r(p); return p.startsWith(`${R}releases?`) && x.length ? [{ ...x[0], target_commitish: 'main' }] : x; };
  await assert.rejects(count(w), /no release/);
});

test('the number is kept 30 minutes: a later call prints it with no GitHub read, a failed read keeps nothing', async () => {
  const store = new Map(), db = { kvJson: (k, ...v) => (v.length ? store.set(k, v[0]) : store.get(k) ?? null) };
  const w = world({ releases: [['v0.1.0', 6, 300]], runs: [[6, 290]] });
  assert.equal(await shipped({ db, ...w, now: NOW }), 0);
  const reads = w.asked.length;
  assert.ok(reads > 0);
  w.workflow = 'x';
  assert.equal(await shipped({ db, ...w, now: NOW + 29 * 60_000 }), 0, 'the stored number');
  assert.equal(w.asked.length, reads);
  w.text = async () => 'x';
  assert.equal(await shipped({ db, ...w, now: NOW + 31 * 60_000 }), 1, 'read again after 30 minutes');
  const bad = { db: { kvJson: (k, ...v) => (v.length ? assert.fail('kept a failed read') : null) }, read: async () => { throw new Error('HTTP 502'); }, text: async () => '', now: NOW };
  await assert.rejects(shipped(bad), /502/);
  assert.ok(store.get(KEY).at > NOW);
});

test('the command prints one number or the usage, and is listed in the usage text', () => {
  const home = mkdtempSync(join(tmpdir(), 'of-rel-'));
  try {
    const r = spawnSync('node', [join(root, 'bin/of.mjs'), 'releases'], { encoding: 'utf8', env: { ...process.env, OF_HOME: home } });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /usage: releases check --shipped/);
    assert.match(execFileSync('node', [join(root, 'bin/of.mjs'), 'help'], { encoding: 'utf8', env: { ...process.env, OF_HOME: home } }), /releases check --shipped/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a failed release run of the last 24 hours counts one fault, an older one none', async () => {
  const base = { releases: [['v0.2.0', 6, 300], ['v0.1.0', 3, 600]], runs: [[6, 290], [5, 200], [3, 590]] };
  assert.equal(await count(world(base)), 0);
  assert.equal(await count(world({ ...base, failed: [60, 600] })), 2);
  assert.equal(await count(world({ ...base, failed: [3000] })), 0);
});
