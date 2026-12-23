import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inside, refresh, scan, isKept, canaryMisses } from '../scripts/app-public/check.mjs';

const WORD = 'zorbleflux';
const AT = String.fromCharCode(64);
const WORDS = [WORD, 'other thing'];
const sh = (d, ...a) => execFileSync('git', ['-C', d, '-c', 'user.name=Pat Roe', '-c', `user.email=pat${AT}example.invalid`, ...a], { encoding: 'utf8' });

// A stand-in gitleaks: reports each line that carries a key-shaped token, as the real tool's json report does.
function fakeGitleaks(dir) {
  const bin = join(dir, 'gitleaks');
  writeFileSync(bin, `#!/usr/bin/env node
const { execFileSync } = require('node:child_process'); const fs = require('node:fs');
const a = process.argv; const src = a[a.indexOf('--source') + 1]; const out = a[a.indexOf('--report-path') + 1];
const log = execFileSync('git', ['-C', src, 'log', '--all', '-p', '--format=commit %H'], { encoding: 'utf8' });
const found = []; let commit = '', file = '', n = 0;
for (const l of log.split('\\n')) {
  if (l.startsWith('commit ')) commit = l.slice(7);
  else if (l.startsWith('+++ b/')) { file = l.slice(6); n = 0; }
  else if (l.startsWith('+')) { n++; if (/ghp_[A-Za-z0-9]{36}|key_[A-Z]{20}/.test(l)) found.push({ Commit: commit, File: file, StartLine: n }); }
}
fs.writeFileSync(out, JSON.stringify(found));
`);
  chmodSync(bin, 0o755);
  return bin;
}

function makeCopy(root, { plant = [] } = {}) {
  const copy = join(root, 'copy');
  const repo = join(copy, 'repo');
  mkdirSync(join(repo, 'web/art'), { recursive: true });
  mkdirSync(join(copy, 'meta/runs'), { recursive: true });
  sh(repo, 'init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'clean\n');
  writeFileSync(join(repo, 'web/art/kept.png'), 'x');
  const files = {
    word: ['notes.txt', `about ${WORD}\n`], name: [`${WORD}.txt`, 'x\n'], picture: ['docs/shot.png', 'x'],
    key: ['k.txt', `key_${'ABCDEFGHIJKLMNOPQRST'}\n`],
  };
  for (const k of plant) if (files[k]) { mkdirSync(join(repo, files[k][0], '..'), { recursive: true }); writeFileSync(join(repo, files[k][0]), files[k][1]); }
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', plant.includes('message') ? `fix ${WORD}` : 'fix');
  if (plant.includes('branch')) sh(repo, 'branch', `x-${WORD}`);
  const meta = k => writeFileSync(join(copy, 'meta', k.file), JSON.stringify(k.list));
  const t = n => plant.includes(n) ? [{ number: 7, title: WORD }] : [{ number: 7, title: 'clean' }];
  meta({ file: 'pulls.json', list: t('pull') }); meta({ file: 'issues.json', list: t('issue') }); meta({ file: 'releases.json', list: t('release') });
  writeFileSync(join(copy, 'meta/runs/1.log'), plant.includes('log') ? `run ${WORD}\n` : 'run ok\n');
  writeFileSync(join(copy, 'meta/fetched.json'), JSON.stringify({ at: Date.now() }));
  return copy;
}

function setup(plant) {
  const root = mkdtempSync(join(tmpdir(), 'apc-'));
  const bin = fakeGitleaks(root);
  writeFileSync(join(root, 'words.txt'), WORDS.join('\n') + '\n');
  const copy = makeCopy(root, { plant });
  refresh(copy, bin);
  return { root, copy, bin, opts: { words: join(root, 'words.txt'), report: join(root, 'report.txt') } };
}

const kinds = r => readFileSync(r, 'utf8').trim().split('\n').map(l => l.split('\t')[0]).sort();

test('a clean copy counts 0 and writes an empty report', () => {
  const s = setup([]);
  try { assert.equal(inside(s.copy, s.opts), 0); } finally { rmSync(s.root, { recursive: true, force: true }); }
});

for (const [plant, kind] of [['word', 'file-content'], ['name', 'file-name'], ['message', 'commit-message'], ['branch', 'ref-name'],
  ['pull', 'pull-request'], ['issue', 'issue'], ['release', 'release'], ['log', 'run-log'], ['picture', 'picture'], ['key', 'key']]) {
  test(`a planted ${plant} is caught as ${kind}`, () => {
    const s = setup([plant]);
    try {
      assert.ok(inside(s.copy, s.opts) >= 1);
      assert.ok(kinds(s.opts.report).includes(kind), kinds(s.opts.report).join());
    } finally { rmSync(s.root, { recursive: true, force: true }); }
  });
}

test('an author with a private word and an old commit id are caught', () => {
  const s = setup([]);
  try {
    const repo = join(s.copy, 'repo');
    writeFileSync(join(repo, 'b.txt'), 'b\n'); sh(repo, 'add', '.');
    sh(repo, '-c', `user.name=${WORD}`, 'commit', '-q', '-m', 'second');
    const id = sh(repo, 'rev-parse', 'HEAD').trim();
    writeFileSync(join(s.root, 'ids.txt'), `${id}\n${'a'.repeat(40)}\n`);
    refresh(s.copy, s.bin);
    assert.equal(inside(s.copy, { ...s.opts, oldIds: join(s.root, 'ids.txt') }), 2);
    assert.deepEqual(kinds(s.opts.report), ['author', 'old-commit']);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('pictures in the kept folders do not count', () => {
  for (const p of ['web/art/a.png', 'web/icons/a.svg', 'web/integrations/a.png', 'web/favicon.svg', 'web/fixtures/notes/a.png', 'mac/onboarding/art/a.png', '.github/notes/a.svg']) assert.ok(isKept(p), p);
  assert.ok(!isKept('web/artwork/a.png') && !isKept('web/favicon.svg.png'));
});

test('999 when a saved result is over an hour old, never 0', () => {
  const s = setup([]);
  try { assert.equal(inside(s.copy, { ...s.opts, now: Date.now() + 61 * 60 * 1000 }), 999); } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('999 when fetched meta is stale, saved is missing, the copy changed, or the word list is empty', () => {
  const s = setup([]);
  try {
    writeFileSync(join(s.root, 'none.txt'), '\n');
    assert.equal(inside(s.copy, { ...s.opts, words: join(s.root, 'none.txt') }), 999);
    writeFileSync(join(s.copy, 'meta/fetched.json'), JSON.stringify({ at: Date.now() - 2 * 3600 * 1000 }));
    assert.equal(inside(s.copy, s.opts), 999);
    writeFileSync(join(s.copy, 'meta/fetched.json'), JSON.stringify({ at: Date.now() }));
    assert.equal(inside(s.copy, s.opts), 0);
    sh(join(s.copy, 'repo'), 'branch', 'later');
    assert.equal(inside(s.copy, s.opts), 999);
    assert.equal(inside(join(s.root, 'nowhere'), s.opts), 999);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('999 when gitleaks misses the planted key', () => {
  const s = setup([]);
  try {
    writeFileSync(s.bin, '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.argv[process.argv.indexOf("--report-path") + 1], "[]");\n');
    refresh(s.copy, s.bin);
    assert.equal(inside(s.copy, s.opts), 999);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('999 when the scan misses a kind it plants (no private word fits a ref name)', () => {
  assert.deepEqual(canaryMisses([WORD], []), []);
  assert.deepEqual(canaryMisses(['two words'], []), ['no name-safe word to plant']);
});

test('the command prints one number and nothing else', () => {
  const s = setup(['word']);
  try {
    const r = spawnSync(process.execPath, ['scripts/app-public/check.mjs', 'inside', s.copy, '--words', s.opts.words, '--report', s.opts.report], { encoding: 'utf8' });
    assert.equal(r.stdout, '1\n');
    assert.equal(spawnSync(process.execPath, ['scripts/app-public/check.mjs', 'inside'], { encoding: 'utf8' }).stdout, '999\n');
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('scan finds nothing in a clean copy', () => {
  const s = setup([]);
  try { assert.deepEqual(scan(s.copy, { words: WORDS }), []); } finally { rmSync(s.root, { recursive: true, force: true }); }
});

// The part gets-in: the real outbound screen in front of a scratch hub, a planted word, key and picture in each published place.
import { getsIn, getsInTry, tryPlants, MACHINES, PLANT_COUNT } from '../scripts/app-public/check.mjs';

test('gets-in: every plant is refused by the screen, in every place', async () => {
  const r = await tryPlants();
  assert.equal(r.tried, PLANT_COUNT);
  assert.deepEqual(r.got, []);
});

test('gets-in: with the screen turned off every plant gets in, so the count is above 0', async () => {
  const r = await tryPlants({ screenOff: true });
  assert.equal(r.got.length, PLANT_COUNT);
});

test('gets-in prints 0 for three fresh clean results, and 999 when one is missing, old or partial', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apg-'));
  try {
    assert.equal(await getsIn(dir), 999);
    for (const m of MACHINES) await getsInTry(dir, m);
    assert.equal(await getsIn(dir), 0);
    assert.equal(await getsIn(dir, { now: Date.now() + 61 * 60 * 1000 }), 999);
    writeFileSync(join(dir, 'gets-in-railway.json'), JSON.stringify({ at: Date.now(), machine: 'railway', tried: 3, got: [] }));
    assert.equal(await getsIn(dir), 999);
    writeFileSync(join(dir, 'gets-in-railway.json'), JSON.stringify({ at: Date.now(), machine: 'railway', tried: PLANT_COUNT, got: ['word@file', 'key@comment'] }));
    assert.equal(await getsIn(dir), 2);
    const r = spawnSync(process.execPath, ['scripts/app-public/check.mjs', 'gets-in', dir], { encoding: 'utf8' });
    assert.equal(r.stdout, '2\n');
    assert.equal(r.stderr, '');
    await assert.rejects(getsInTry(dir, 'laptop'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
