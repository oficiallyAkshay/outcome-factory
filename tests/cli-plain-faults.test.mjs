import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Runs the command line with warnings on (no --no-warnings), in an empty folder with its own empty home.
const bin = join(import.meta.dirname, '../bin/of.mjs');
function cli(...args) {
  const dir = mkdtempSync(join(tmpdir(), 'of-cli-'));
  try { return spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, OF_HOME: join(dir, 'home'), NODE_OPTIONS: '' } }); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

test('status with no outcome-factory.json says so in one line and exits 1', () => {
  const r = cli('status');
  assert.equal(r.status, 1);
  const lines = r.stderr.trim().split('\n');
  assert.equal(lines.length, 1, r.stderr);
  assert.match(lines[0], /outcome-factory\.json/);
  assert.match(lines[0], /outcome-factory init/);
  assert.match(lines[0], /--config/);
  assert.doesNotMatch(r.stderr, /\n\s+at |ENOENT|node:fs/);
});

test('version writes no ExperimentalWarning, yet other warnings still print', () => {
  const r = cli('version');
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  const other = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(join(import.meta.dirname, '../src/quiet-sqlite.mjs'))}); await import('node:sqlite'); process.emitWarning('kept', 'ExperimentalWarning');`], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
  assert.match(other.stderr, /ExperimentalWarning: kept/);
  assert.doesNotMatch(other.stderr, /SQLite/);
});

test('an unknown command prints it and the usage to stderr and exits 1', () => {
  const r = cli('stauts');
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^unknown command: stauts\n/);
  assert.match(r.stderr, /outcome-factory init \[dir\]/);
});

test('a window flag with no number before the next flag is not refused as ambiguous', () => {
  const r = cli('stops', '--hours', '--repeats');
  assert.doesNotMatch(r.stderr, /ambiguous|parse_args/);
  assert.match(r.stderr, /^stops: /);
});

test('faults with no window number takes the 24 hour default and does not print the usage', () => {
  for (const args of [['faults', '--hours', '--untyped'], ['faults', '--untyped']]) {
    const r = cli(...args);
    assert.doesNotMatch(r.stdout + r.stderr, /usage: faults|ambiguous|parse_args/, args.join(' '));
    assert.match(r.stderr, /outcome-factory\.json not found/, args.join(" "));
  }
});

test('a window flag at the end of the command is not refused as missing its number', () => {
  const r = cli('stops', '--repeats', '--hours');
  assert.doesNotMatch(r.stderr, /argument missing|parse_args/);
  assert.match(r.stderr, /^stops: /);
});

test('a repo flag with no name before the next flag is not refused as ambiguous', () => {
  const r = cli('releases', 'check', '--repo', '--culprits');
  assert.doesNotMatch(r.stderr, /ambiguous|parse_args/);
  assert.match(r.stderr, /^releases check: /);
});

test('a config flag with no file before the next flag is not refused as ambiguous', () => {
  const r = cli('stops', '--config', '--canceled');
  assert.doesNotMatch(r.stderr, /ambiguous|parse_args/);
});

test('a repo flag with no name at the end of the line is not refused either', () => {
  const r = cli('releases', 'check', '--culprits', '--repo');
  assert.doesNotMatch(r.stderr, /argument missing|parse_args/);
  assert.match(r.stderr, /^releases check: /);
});

test('an unknown command names itself again on the last line of stderr', () => {
  const r = cli('stauts');
  assert.match(r.stderr, /\nunknown command: stauts\n$/);
  assert.match(r.stderr, /instructions check/);
});

test('each command run with a missing argument prints its usage on stderr and exits 1', () => {
  for (const args of [['restart'], ['report'], ['open-stream'], ['install'], ['burst'], ['lane'], ['screen'], ['file']]) {
    const r = cli(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /usage/i, args.join(' '));
    assert.equal(r.stdout, '', args.join(' '));
  }
});

test('webhooks, phone, schema, runbook, workflow, trial and goal with no argument print usage on stderr and exit 1', () => {
  for (const args of [['webhooks'], ['phone'], ['schema'], ['runbook'], ['workflow'], ['trial'], ['goal']]) {
    const r = cli(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /usage|outcome-factory/i, args.join(' '));
    assert.doesNotMatch(r.stderr, /not found/, args.join(' '));
    assert.equal(r.stdout, '', args.join(' '));
  }
});

test('no help line is longer than 100 bytes, for help, --help, serve --help and an unknown command', () => {
  for (const args of [['--help'], ['help'], ['serve', '--help'], ['stauts']]) {
    const r = cli(...args);
    const text = args[0] === 'stauts' ? r.stderr : r.stdout;
    const longest = Math.max(...text.split('\n').map(l => Buffer.byteLength(l)));
    assert.ok(longest <= 100, `${args.join(' ')}: longest line ${longest} bytes`);
  }
});

test('serve --help shows only the serve usage, and slots --help lists every slots check option', () => {
  assert.equal(cli('serve', '--help').stdout.trim(), 'outcome-factory serve [--port n]');
  assert.match(cli('slots', '--help').stdout, /--unnamed/);
  assert.match(cli('--help').stdout, /slots check .*--unnamed/);
});

test('an unknown command prints the help once', () => {
  const r = cli('stauts');
  assert.equal(r.stderr.split('\n').filter(l => l.startsWith('outcome-factory init ')).length, 1);
});

test('bad input to six commands ends in one plain line, exit 1, no stack trace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-bad-'));
  try {
    const env = { ...process.env, OF_HOME: join(dir, 'home'), NODE_OPTIONS: '' };
    assert.equal(spawnSync(process.execPath, [bin, 'init', '.'], { cwd: dir, encoding: 'utf8', env }).status, 0);
    const cases = [
      [['lane', 'nope', 'live'], /no lane or pool nope/],
      [['workflow', 'plan', 'nope'], /no workflow: nope/],
      [['trial', 'check', 'nope'], /unknown change "nope"/],
      [['restart'], /usage/],
      [['slots', 'set', 'bogus', '3'], /usage/],
      [['lane', 'nope'], /usage/]
    ];
    for (const [args, re] of cases) {
      const r = spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: 'utf8', env });
      assert.equal(r.status, 1, args.join(' '));
      assert.equal(r.stderr.trim().split('\n').length, 1, `${args.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, re);
      assert.doesNotMatch(r.stderr, /\n\s+at |node:internal|\^/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a TypeError inside a command prints its stack, while a usage fault still prints one line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-stack-'));
  try {
    const home = join(dir, 'home');
    const env = { ...process.env, OF_HOME: home, NODE_OPTIONS: '' };
    assert.equal(spawnSync(process.execPath, [bin, 'init', '.'], { cwd: dir, encoding: 'utf8', env }).status, 0);
    writeFileSync(join(dir, 'planted.mjs'), "Array.prototype.find = function () { throw new TypeError('planted fault'); };\n");
    const bad = spawnSync(process.execPath, [bin, 'lane', 'nope', 'live'], { cwd: dir, encoding: 'utf8', env: { ...env, NODE_OPTIONS: `--import ${join(dir, 'planted.mjs')}` } });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /TypeError: planted fault\n\s+at .*\.mjs:\d+/);
    const usage = spawnSync(process.execPath, [bin, 'lane', 'nope'], { cwd: dir, encoding: 'utf8', env });
    assert.equal(usage.stderr.trim().split('\n').length, 1, usage.stderr);
    const raised = spawnSync(process.execPath, [bin, 'lane', 'nope', 'live'], { cwd: dir, encoding: 'utf8', env });
    assert.equal(raised.stderr.trim().split('\n').length, 1, raised.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an unknown flag ends in one plain line with no stack, at the top level and on a subcommand', () => {
  for (const args of [['--bogus'], ['doctor', '--bogus']]) {
    const r = cli(...args);
    assert.equal(r.status, 1, args.join(' '));
    const lines = r.stderr.trim().split('\n');
    assert.equal(lines.length, 1, r.stderr);
    assert.equal(lines[0], 'unknown option --bogus; see outcome-factory --help');
    assert.doesNotMatch(r.stderr, /\n\s+at |parse_args|TypeError/);
  }
});
