import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../scripts/test.mjs', import.meta.url));

test('a local run deletes its temp folder and is not repeated on the same code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-runner-'));
  try {
    mkdirSync(join(dir, 'repo', 'tests'), { recursive: true });
    const seen = join(dir, 'seen');
    writeFileSync(join(dir, 'repo', 'tests', 'a.test.mjs'),
      `import { writeFileSync, mkdtempSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nwriteFileSync(${JSON.stringify(seen)}, mkdtempSync(tmpdir() + '/left-'));\n`);
    execFileSync('git', ['init', '-q', join(dir, 'repo')]);
    const env = { ...process.env, HOME: dir, USERPROFILE: dir };
    delete env.OF_TEST_AGAIN;
    const run = () => spawnSync(process.execPath, [runner], { cwd: join(dir, 'repo'), encoding: 'utf8', env });
    assert.equal(run().status, 0);
    assert.equal(existsSync(readFileSync(seen, 'utf8')), false);
    assert.match(run().stdout, /already passed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the isolated list, the shard and the split', async () => {
  const { parseIsolated, shardOf, splitTests } = await import('../scripts/test.mjs');
  const isolated = parseIsolated('# files that run alone\ntests/b.test.mjs  # opens a server\n\n tests/d.test.mjs\n');
  assert.deepEqual([...isolated], ['tests/b.test.mjs', 'tests/d.test.mjs']);
  const files = ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs', 'tests/d.test.mjs', 'tests/e.test.mjs'];
  assert.deepEqual(splitTests(files, isolated), { shared: ['tests/a.test.mjs', 'tests/c.test.mjs', 'tests/e.test.mjs'], alone: ['tests/b.test.mjs', 'tests/d.test.mjs'] });
  const parts = [1, 2, 3].map(p => shardOf(files, `${p}/3`));
  assert.deepEqual(parts.flat().sort(), files);
  assert.deepEqual(parts[0], ['tests/a.test.mjs', 'tests/d.test.mjs']);
  assert.throws(() => shardOf(files, '4/3'), /bad shard/);
});

test('the files not on the isolated list share one process; a listed file runs in its own', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-runner-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'tests'), { recursive: true });
    const pidOf = name => `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(join(dir, 'pids'))}, '${name} ' + process.pid + '\\n');\n`;
    for (const n of ['a', 'b', 'c']) writeFileSync(join(repo, 'tests', `${n}.test.mjs`), pidOf(n));
    writeFileSync(join(repo, 'tests', 'isolated.txt'), 'tests/c.test.mjs # made-up reason\n');
    execFileSync('git', ['init', '-q', repo]);
    const env = { ...process.env, HOME: dir, USERPROFILE: dir };
    const r = spawnSync(process.execPath, [runner, 'tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs'], { cwd: repo, encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const pid = Object.fromEntries(readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n').map(l => l.split(' ')));
    assert.equal(pid.a, pid.b);
    assert.notEqual(pid.a, pid.c);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a file on the timed list runs after every other file, one at a time, each in its own process', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-runner-'));
  try {
    const repo = join(dir, 'repo'), log = join(dir, 'log');
    mkdirSync(join(repo, 'tests'), { recursive: true });
    const timed = name => `import { appendFileSync } from 'node:fs';\nconst at = () => appendFileSync(${JSON.stringify(log)}, '${name} ' + process.pid + ' ' + Date.now() + '\\n');\n`
      + 'at();\nawait new Promise(r => setTimeout(r, 300));\nat();\n';
    for (const n of ['t1', 'a', 't2', 'b']) writeFileSync(join(repo, 'tests', `${n}.test.mjs`), timed(n));
    writeFileSync(join(repo, 'tests', 'timed.txt'), '# made-up list\ntests/t1.test.mjs # a time limit\ntests/t2.test.mjs\n');
    execFileSync('git', ['init', '-q', repo]);
    const env = { ...process.env, HOME: dir, USERPROFILE: dir };
    const r = spawnSync(process.execPath, [runner, ...['t1', 'a', 't2', 'b'].map(n => `tests/${n}.test.mjs`)], { cwd: repo, encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const rows = readFileSync(log, 'utf8').trim().split('\n').map(l => l.split(' '));
    const span = n => { const t = rows.filter(x => x[0] === n).map(x => Number(x[2])); return [Math.min(...t), Math.max(...t)]; };
    const pid = n => rows.find(x => x[0] === n)[1];
    assert.equal(pid('a'), pid('b'), 'the other files still share one process');
    assert.equal(new Set([pid('a'), pid('t1'), pid('t2')]).size, 3, 'each timed file has its own process');
    const [a, b, t1, t2] = ['a', 'b', 't1', 't2'].map(span), done = Math.max(a[1], b[1]);
    assert.ok(t1[0] >= done && t2[0] >= done, 'the timed files start after every other file ended');
    assert.ok(t1[1] <= t2[0] || t2[1] <= t1[0], 'the timed files never run at the same time');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
