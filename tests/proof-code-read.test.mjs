// Every typed proof source is read by code with a selector (src/proof-select.mjs, src/proof-code-read.mjs): no agent session for a
// typed source, a typed proof with no selector is refused at each proof door, and a source code cannot read is stored unread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { readDue, checkNow } from '../src/proof-read.mjs';
import { scheduleProofs } from '../src/proof-schedule.mjs';
import { selectFault, selectValue, selectItems } from '../src/proof-select.mjs';
import { proofFaults, loosenings } from '../src/proof-typed.mjs';
import { proofsFaults, writeProofs } from '../src/proof-write.mjs';
import { shapeFaults } from '../src/watch.mjs';
import { typedProof } from './fixtures/proof.mjs';

const T0 = Date.UTC(2026, 11, 23, 15), HOUR = 3_600_000;
const body = o => ({ text: async () => JSON.stringify(o), ok: true, status: 200 });
// Each type with its source, what the engine's reader gives for it, and the number the selector takes.
const CASES = {
  'pull-request': { source: { repo: 'o/a', number: 7, select: 'field:merged' }, gives: { merged: true }, value: 1 },
  'ci-check': { source: { repo: 'o/a', workflow: 'ci', branch: 'main', select: 'field:workflow_runs.0.conclusion=success' }, gives: { workflow_runs: [{ conclusion: 'success' }] }, value: 1 },
  'github-query': { source: { repo: 'o/a', query: 'releases', select: 'count:' }, gives: [{}, {}, {}], value: 3 },
  'web-page': { source: { url: 'https://status.example/n', read: 'the count', select: 'field:stats.up' }, gives: { stats: { up: 99.5 } }, value: 99.5 },
  file: { source: { path: '/tmp/x.log', read: 'done lines', select: 'match:^done' }, gives: 'done\nnope\ndone\n', value: 2, readOn: 'engine Mac' },
  command: { source: { command: 'echo 5', read: 'five', select: 'number' }, gives: '5\n', value: 5, readOn: 'engine Mac' },
  'board-query': { source: { query: 'open', select: 'count:items' }, gives: { items: [1, 2] }, value: 2 },
  metric: { source: { provider: 'ph', name: 'reads', select: 'field:total' }, gives: { total: 12 }, value: 12 },
};
const ctxFor = (type, gives) => {
  const text = typeof gives === 'string' ? gives : JSON.stringify(gives);
  return { machine: 'engine Mac', slug: n => `o/${n}`, gh: async () => text, fetch: async () => ({ ...body(gives), text: async () => text }), read: async () => text, shell: async () => text,
    boardQuery: async () => text, metric: async () => text };
};
function world(source, readOn = ['file', 'command'].includes(source.type) ? 'engine Mac' : 'anywhere', target = { comparison: '>=', number: 1, unit: 'count' }, due = true) {
  const clock = { now: T0 }, db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'G', body: '## Done when\n- It holds [n]' });
  db.setTypedProof('G', 1, typedProof({ target, source, readOn }));
  if (due) { scheduleProofs(db); clock.now += HOUR; scheduleProofs(db); }
  return db;
}

for (const [type, c] of Object.entries(CASES)) {
  test(`a due ${type} proof is read by code with its selector: a check-in with the value, and nothing left for a model session`, async () => {
    const db = world({ type, ...c.source }, c.readOn ?? 'anywhere');
    const out = await readDue(db, db.ticket('G'), { sync: async () => null, ctx: ctxFor(type, c.gives) });
    assert.deepEqual(out.proofs, [], 'no proof is left for the agent read');
    assert.equal(out.coded.length, 1);
    assert.equal(out.coded[0].checkIn.value, c.value);
  });
}

test('a typed proof is read the same way when the owner checks it now: code stores the manual check-in', async () => {
  const db = world({ type: 'metric', ...CASES.metric.source }, 'anywhere', undefined, false);
  const got = await checkNow(db, 'G', db.lines('G')[0], { ctx: ctxFor('metric', CASES.metric.gives) });
  assert.equal(got.read, 'code');
  assert.equal(db.checkIns('G', 1, { manual: true })[0].value, 12);
});

test('a source code cannot read stores an unread check-in with its reason, and starts no agent', async () => {
  const cannot = [
    [{ type: 'web-page', url: 'https://down.example/', read: 'x', select: 'field:n' }, { ...ctxFor('web-page', {}), fetch: async () => ({ ok: false, status: 503 }) }, /answered 503/],
    [{ type: 'web-page', url: 'https://up.example/', read: 'x', select: 'field:n' }, ctxFor('web-page', { other: 1 }), /no value at n/],
    [{ type: 'web-page', url: 'https://up.example/', read: 'x', select: 'field:n' }, ctxFor('web-page', 'plain words'), /did not give JSON/],
    [{ type: 'pull-request', repo: 'nameless', number: 1, select: 'field:merged' }, { ...ctxFor('pull-request', {}), slug: () => null }, /cannot name as owner\/name|can name as owner\/name/],
    [{ type: 'metric', provider: 'ph', name: 'x', select: 'field:n' }, { ...ctxFor('metric', {}), metric: null }, /no reader for the metric provider/],
    [{ type: 'board-query', query: 'q', select: 'count:' }, { ...ctxFor('board-query', {}), boardQuery: null }, /no board reader/],
    [{ type: 'command', command: 'echo hi', select: 'number' }, { ...ctxFor('command', 'hi'), machine: 'engine Mac' }, /anything but one number/],
    [{ type: 'web-page', url: 'https://old.example/', read: 'x' }, ctxFor('web-page', {}), /no selector code can run/],
  ];
  for (const [source, ctx, why] of cannot) {
    const db = world(source);
    const out = await readDue(db, db.ticket('G'), { sync: async () => null, ctx });
    assert.deepEqual(out.proofs, [], `${source.type}: no agent read`);
    assert.equal(out.coded[0].checkIn.unread, true, source.type);
    assert.match(out.coded[0].checkIn.reason, why);
  }
  const db = world({ type: 'file', path: '/tmp/x', read: 'x', select: 'match:a' }, 'dev Mac');
  const out = await readDue(db, db.ticket('G'), { sync: async () => null, ctx: ctxFor('file', 'a') });
  assert.match(out.coded[0].checkIn.reason, /read on dev Mac, not on this machine/);
});

test('a judged-text proof is the only one left for the agent read', async () => {
  const db = world({ type: 'judged-text', text: 'the page', question: 'Is it plain?' }, 'anywhere', 'yes');
  const out = await readDue(db, db.ticket('G'), { ctx: ctxFor('x', '') });
  assert.equal(out.proofs.length, 1);
  assert.deepEqual(out.coded, []);
});

test('the selector grammar: each form reads its number, and a bad one names what to give', () => {
  assert.equal(selectValue('number', ' 87% '), 87);
  assert.equal(selectValue('field:a.b.0', '{"a":{"b":["4"]}}'), 4);
  assert.equal(selectValue('field:a=ok', '{"a":"ok"}'), 1);
  assert.equal(selectValue('field:a=ok', '{"a":"no"}'), 0);
  assert.equal(selectValue('count:xs', '{"xs":[1,2,3]}'), 3);
  assert.equal(selectValue('match:^x', 'x\ny\nxx'), 2);
  assert.throws(() => selectValue('count:xs', '{"xs":1}'), /not a list/);
  assert.throws(() => selectValue('field:a', '{"a":"words"}'), /not a number/);
  assert.equal(selectFault('judged-text', undefined), null);
  assert.match(selectFault('web-page', undefined), /missing: give "select"/);
  assert.match(selectFault('web-page', 'read the page'), /not a selector code can run/);
  assert.match(selectFault('web-page', 'number'), /number reads a command/);
  assert.match(selectFault('web-page', 'match:('), /not a regular expression/);
  assert.match(selectFault('web-page', 'field:'), /names no path/);
  assert.equal(selectFault('command', 'number'), null);
});

test('a new typed proof with no selector is refused at each proof door, and the fault names the field', () => {
  const bare = typedProof({ source: { type: 'web-page', url: 'https://x.example', read: 'n' } });
  assert.deepEqual(proofFaults(bare), [], 'a proof stored before the rule still reads');
  const faults = proofFaults(bare, { select: true });
  assert.deepEqual(faults.map(f => f.field), ['source.select']);
  assert.match(faults[0].reason, /field:<path>/);
  assert.match(proofsFaults([{ line: 1, proof: bare }], 1)[0], /source\.select: missing/, 'the writer and the filing plan');
  assert.match(shapeFaults({ lines: [{ line: 1, result: 'wait', addProof: bare }] }, 1)[0], /source\.select: missing/, 'a review\'s addProof');
  const db = open(':memory:');
  db.upsertTicket({ id: 'O', source: 'local', job: 'review', intent: 'open', body: '## Done when\n- One' });
  assert.throws(() => writeProofs(db, 'O', [{ line: 1, proof: bare }]), /source\.select: missing/, 'the edit route');
  assert.deepEqual(proofsFaults([{ line: 1, proof: typedProof({ target: 'yes', source: { type: 'judged-text', text: 't', question: 'A real question about the page body?', evidence: [{ type: 'web-page', url: 'https://example.com/a', read: 'the page', select: 'match:plain' }] } }) }], 1), [], 'judged-text needs none');
});

test('a proof moved from a typed source to judged-text is a loosening, the owner\'s edit only', () => {
  const typed = typedProof({ source: { type: 'web-page', url: 'https://x.example', read: 'n', select: 'field:n' } });
  const judged = typedProof({ source: { type: 'judged-text', text: 't', question: 'How many?' } });
  assert.match(loosenings(typed, judged)[0], /agent read of a line code can read/);
  assert.deepEqual(loosenings(judged, typed), []);
});

test('the engine\'s own readers run a command and read a file on this machine', async () => {
  const { readByCode, defaultContext } = await import('../src/proof-code-read.mjs');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const file = join(mkdtempSync(join(tmpdir(), 'code-read-')), 'run.log');
  writeFileSync(file, 'done\ndone\nwait\n');
  const ctx = defaultContext({ machine: 'engine Mac' });
  assert.equal((await readByCode({ readOn: 'engine Mac', source: { type: 'command', command: 'printf 42', select: 'number' } }, ctx)).value, 42);
  assert.equal((await readByCode({ readOn: 'engine Mac', source: { type: 'file', path: file, select: 'match:^done' } }, ctx)).value, 2);
  assert.match((await readByCode({ readOn: 'engine Mac', source: { type: 'file', path: `${file}.gone`, select: 'match:x' } }, ctx)).reason, /could not be read/);
  assert.match((await readByCode({ readOn: 'anywhere', source: { type: 'nothing' } }, ctx)).reason, /no code reader/);
});

test('a command source that names outcome-factory runs this engine, not an older copy first on the PATH', async () => {
  const { readByCode, defaultContext } = await import('../src/proof-code-read.mjs');
  const { VERSION } = await import('../src/update.mjs');
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'old-copy-'));
  writeFileSync(join(dir, 'outcome-factory'), '#!/bin/sh\necho "Unknown option" >&2\nexit 1\n');
  chmodSync(join(dir, 'outcome-factory'), 0o755);
  const was = process.env.PATH;
  process.env.PATH = `${dir}:${was}`;
  try {
    const got = await readByCode({ readOn: 'engine Mac', source: { type: 'command', command: 'outcome-factory version | tr -d .', select: 'number' } }, defaultContext({ machine: 'engine Mac' }));
    assert.equal(got.value, Number(VERSION.replace(/\./g, '')));
  } finally { process.env.PATH = was; }
});

test('a command that prints a report names its first line in the reason', async () => {
  const { selectValue } = await import('../src/proof-select.mjs');
  assert.throws(() => selectValue('number', 'usage: stops --repeats\nmore'), /anything but one number: "usage: stops --repeats" and more lines/);
  assert.throws(() => selectValue('number', ''), /anything but one number: nothing/);
});

test('a shim the system swept from its folder is written again, so the older copy on the PATH never answers', async () => {
  const { ownCommandDir } = await import('../src/proof-code-read.mjs');
  const { existsSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = ownCommandDir();
  rmSync(join(dir, 'outcome-factory'));
  const again = ownCommandDir();
  assert.ok(existsSync(join(again, 'outcome-factory')) && existsSync(join(again, 'of')), 'both shims exist after the sweep');
});

test('a command source that names outcome-factory reads the engine\'s config, not one in the home folder', async () => {
  const { readByCode, defaultContext } = await import('../src/proof-code-read.mjs');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const missing = join(mkdtempSync(join(tmpdir(), 'cfg-')), 'outcome-factory.json');
  const was = process.env.OF_CONFIG;
  process.env.OF_CONFIG = missing;
  try {
    const got = await readByCode({ readOn: 'engine Mac', source: { type: 'command', command: `outcome-factory status 2>&1 | grep -c '${missing}'`, select: 'number' } }, defaultContext({ machine: 'engine Mac' }));
    assert.equal(got.value, 1); // the error names the engine's config path, so the command looked there
  } finally { if (was === undefined) delete process.env.OF_CONFIG; else process.env.OF_CONFIG = was; }
});

test('a command the engine copy does not know the option of is unread with the code option-unreleased', async () => {
  const { readByCode } = await import('../src/proof-code-read.mjs');
  const err = Object.assign(new Error("/bin/sh exited 1: TypeError [ERR_PARSE_ARGS_UNKNOWN_OPTION]: Unknown option '--new-flag'"), { code: 1 });
  const r = await readByCode({ readOn: 'm', source: { type: 'command', command: 'x --new-flag' } }, { machine: 'm', shell: async () => { throw err; } });
  assert.equal(r.unread, true);
  assert.equal(r.code, 'option-unreleased');
});

test('an option refusal whose head is cut off is still option-unreleased', async () => {
  const { readByCode } = await import('../src/proof-code-read.mjs');
  const err = Object.assign(new Error("/bin/sh exited 1: nt starting with a '-', place it at the end of the command after '--', as in '-- \"--new-flag\"'\n    at checkOptionUsage (node:internal/util/parse_args/parse_args:102:13)"), { code: 1 });
  const r = await readByCode({ readOn: 'm', source: { type: 'command', command: 'x --new-flag' } }, { machine: 'm', shell: async () => { throw err; } });
  assert.equal(r.code, 'option-unreleased');
});

test('a ci-check names the workflow by its file: a bare name gets .yml', async () => {
  const { READERS, workflowFile } = await import('../src/proof-code-read.mjs');
  assert.equal(workflowFile('canary'), 'canary.yml');
  assert.equal(workflowFile('gate.yaml'), 'gate.yaml');
  assert.equal(workflowFile('1234'), '1234');
  let path;
  await READERS['ci-check']({ repo: 'o/a', workflow: 'canary', branch: 'main' }, { gh: async p => { path = p; return '{}'; } });
  assert.match(path, /actions\/workflows\/canary\.yml\/runs\?branch=main/);
});

test('a command the engine copy does not know at all is option-unreleased, also when only the end of its usage text is kept', async () => {
  const { readByCode } = await import('../src/proof-code-read.mjs');
  const err = Object.assign(new Error('/bin/sh exited 1: d|--unread-repeats | proof canary --use <repo> | lanes | lane <id> <live|off> |\nunknown command: instructions'), { code: 1 });
  const r = await readByCode({ readOn: 'm', source: { type: 'command', command: 'outcome-factory instructions check' } }, { machine: 'm', shell: async () => { throw err; } });
  assert.equal(r.code, 'option-unreleased');
});

test('the usage line of a release that knew only the wait form is option-unreleased', async () => {
  const { readByCode } = await import('../src/proof-code-read.mjs');
  const err = Object.assign(new Error('/bin/sh exited 1: usage: status --github-limit wait [--hours n] [--least n]'), { code: 1 });
  const r = await readByCode({ readOn: 'm', source: { type: 'command', command: 'outcome-factory status --github-limit refused' } }, { machine: 'm', shell: async () => { throw err; } });
  assert.equal(r.code, 'option-unreleased');
  const { causeOf } = await import('../src/proof-unread.mjs');
  assert.equal(causeOf({ reason: err.message }), 'option-unreleased');
});

test('the usage line of a release before questions check chat-replies is option-unreleased', async () => {
  const { readByCode } = await import('../src/proof-code-read.mjs');
  const err = Object.assign(new Error('/bin/sh exited 1: usage: questions check chat-opens|pages [--why] | questions check presses'), { code: 1 });
  const r = await readByCode({ readOn: 'm', source: { type: 'command', command: 'outcome-factory questions check chat-replies' } }, { machine: 'm', shell: async () => { throw err; } });
  assert.equal(r.code, 'option-unreleased');
  const { causeOf } = await import('../src/proof-unread.mjs');
  assert.equal(causeOf({ reason: err.message }), 'option-unreleased');
});

test('a command that gives tar the GNU option --wildcards still reads its source', async () => {
  const { readByCode, defaultContext } = await import('../src/proof-code-read.mjs');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const d = mkdtempSync(join(tmpdir(), 'tarw-'));
  writeFileSync(join(d, 'a.txt'), 'x');
  const command = `cd ${d} && tar -cf t.tar a.txt && tar -tf t.tar --wildcards '*.txt' | wc -l`;
  const got = await readByCode({ readOn: 'm', source: { type: 'command', command, select: 'number' } }, defaultContext({ machine: 'm' }));
  assert.equal(got.value, 1, got.reason);
});

test('on a Mac the GNU tar options are dropped from the command text, so an absolute tar path reads too', async () => {
  const { dropGnuTarOptions } = await import('../src/proof-code-read.mjs');
  assert.equal(dropGnuTarOptions("/usr/bin/tar -tf t.tar --wildcards '*.txt' | wc -l", 'darwin'), "/usr/bin/tar -tf t.tar '*.txt' | wc -l");
  assert.equal(dropGnuTarOptions('tar --no-wildcards -tf t.tar', 'darwin'), 'tar -tf t.tar');
  assert.equal(dropGnuTarOptions('tar -tf t.tar --wildcards x', 'linux'), 'tar -tf t.tar --wildcards x');
  const script = "python3 - <<'EOF'\nfor f in fs:\n    if ok(f):\n        n += 1\nEOF";
  assert.equal(dropGnuTarOptions(script, 'darwin'), script);
  assert.equal(dropGnuTarOptions(`${script}\ntar --wildcards -tf t`, 'darwin'), `${script}\ntar -tf t`);
  // An option that starts its own line takes only itself: the blanks before it are the indent of that line.
  assert.equal(dropGnuTarOptions('for f in a; do\n    --wildcards x\ndone', 'darwin'), 'for f in a; do\n     x\ndone');
});

test('on a Mac a script with nested indexes and a loop body keeps its indent', async () => {
  const { dropGnuTarOptions } = await import('../src/proof-code-read.mjs');
  const script = "python3 - <<'PY'\nk = [[1, 2], [3, 4]]\nfor j in range(1):\n    if late(j, k[j + 1][1]): break\nPY";
  assert.equal(dropGnuTarOptions(script, 'darwin'), script);
});

test('a command that prints its count and exits 1 with no error text (a zero count) is read, not unread', async () => {
  const { readByCode, defaultContext } = await import('../src/proof-code-read.mjs');
  const ctx = defaultContext({ machine: 'engine Mac' });
  const src = command => ({ readOn: 'engine Mac', source: { type: 'command', command, select: 'number' } });
  assert.equal((await readByCode(src('printf 0; exit 1'), ctx)).value, 0);
  assert.match((await readByCode(src('printf 3; echo broke >&2; exit 1'), ctx)).reason, /could not be read/);
  assert.match((await readByCode(src('exit 1'), ctx)).reason, /could not be read/);
});

test('a command that exits 1 with no output and no error text is counted as none for a match selector, and says why otherwise', async () => {
  const { readByCode, defaultContext } = await import('../src/proof-code-read.mjs');
  const ctx = defaultContext({ machine: 'engine Mac' });
  const src = (command, select) => ({ readOn: 'engine Mac', source: { type: 'command', command, select } });
  assert.equal((await readByCode(src('exit 1', 'match:x'), ctx)).value, 0);
  assert.match((await readByCode(src('exit 1', 'number'), ctx)).reason, /exited 1 with no output and no error text/);
});

test('the git shim skips an engine folder that is no repository and reads the managed checkout', async () => {
  const { GIT_SHIM } = await import('../src/proof-code-read.mjs');
  const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const base = mkdtempSync(join(tmpdir(), 'gitshim-'));
  const bin = join(base, 'bin'), plain = join(base, 'installed'), repo = join(base, 'checkout'), home = join(base, 'home');
  for (const d of [bin, plain, repo, home]) mkdirSync(d);
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'a.txt'), 'x');
  execFileSync('git', ['-C', repo, 'add', 'a.txt']);
  writeFileSync(join(bin, 'git'), GIT_SHIM([plain, repo], home), { mode: 0o755 });
  const out = execFileSync('/bin/sh', ['-c', 'git ls-files'], { cwd: home, env: { ...process.env, GIT_CEILING_DIRECTORIES: base, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  assert.equal(out.trim(), 'a.txt');
});

test('the git shim reads no other repository: a plain folder fails, and so does the home folder when the engine has none', async () => {
  const { GIT_SHIM } = await import('../src/proof-code-read.mjs');
  const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync, execFileSync } = await import('node:child_process');
  const base = mkdtempSync(join(tmpdir(), 'gitshim-'));
  const bin = join(base, 'bin'), plain = join(base, 'installed'), other = join(base, 'repos', 'other'), home = join(base, 'home'), tmp = join(base, 'tmp');
  for (const d of [bin, plain, other, home, tmp]) mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', other]);
  writeFileSync(join(other, 'b.txt'), 'x');
  execFileSync('git', ['-C', other, 'add', 'b.txt']);
  writeFileSync(join(bin, 'git'), GIT_SHIM([plain], home), { mode: 0o755 });
  const run = cwd => spawnSync('/bin/sh', ['-c', 'git ls-files'], { cwd, env: { ...process.env, GIT_CEILING_DIRECTORIES: base, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  assert.notEqual(run(tmp).status, 0);
  assert.match(run(tmp).stderr, /not a git repository/);
  assert.notEqual(run(home).status, 0);
  assert.match(run(home).stderr, /not a git repository/);
});

test('the git shim writes nowhere else: git init in a plain folder makes the repository there', async () => {
  const { GIT_SHIM } = await import('../src/proof-code-read.mjs');
  const { mkdtempSync, writeFileSync, mkdirSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const base = mkdtempSync(join(tmpdir(), 'gitshim-'));
  const bin = join(base, 'bin'), repo = join(base, 'checkout'), home = join(base, 'home'), tmp = join(base, 'tmp');
  for (const d of [bin, repo, home, tmp]) mkdirSync(d);
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(bin, 'git'), GIT_SHIM([repo], home), { mode: 0o755 });
  execFileSync('/bin/sh', ['-c', 'git init -q'], { cwd: tmp, env: { ...process.env, GIT_CEILING_DIRECTORIES: base, PATH: `${bin}:${process.env.PATH}` } });
  assert.ok(existsSync(join(tmp, '.git')));
});

test('the git shim names only the engine\'s own configured repository folder after the engine folders', async () => {
  const { ownCommandDir } = await import('../src/proof-code-read.mjs');
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = ownCommandDir(['/srv/configured/outcome-factory', '/srv/configured/repo one']);
  assert.match(readFileSync(join(dir, 'git'), 'utf8'), /'\/srv\/configured\/outcome-factory'/);
  assert.doesNotMatch(readFileSync(join(dir, 'git'), 'utf8'), /repo one/);
  assert.doesNotMatch(readFileSync(join(dir, 'node'), 'utf8'), /repo one/);
});

test('a command that says only some of its things are measured yet is unread with the code source-pending', async () => {
  const { readByCode } = await import('../src/proof-code-read.mjs');
  const err = Object.assign(new Error('/bin/sh exited 1: only 0 of 214 things left alone have a size yet'), { code: 1 });
  const r = await readByCode({ readOn: 'm', source: { type: 'command', command: 'x count' } }, { machine: 'm', shell: async () => { throw err; } });
  assert.equal(r.unread, true);
  assert.equal(r.code, 'source-pending');
});

test('the node shim finds a relative script of an engine folder when the command runs from the home folder', async () => {
  const { NODE_SHIM } = await import('../src/proof-code-read.mjs');
  const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const base = mkdtempSync(join(tmpdir(), 'nodeshim-'));
  const bin = join(base, 'bin'), repo = join(base, 'checkout'), home = join(base, 'home');
  for (const d of [bin, repo, home, join(repo, 'tools')]) mkdirSync(d);
  writeFileSync(join(repo, 'tools', 'n.mjs'), 'console.log(42)');
  writeFileSync(join(bin, 'node'), NODE_SHIM(process.execPath, [join(base, 'none'), repo], home), { mode: 0o755 });
  const run = c => execFileSync('/bin/sh', ['-c', c], { cwd: home, env: { ...process.env, NODE_TEST_CONTEXT: undefined, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' }).trim();
  assert.equal(run('node tools/n.mjs'), '42');
  const away = join(base, 'away'); mkdirSync(away);
  assert.throws(() => execFileSync('/bin/sh', ['-c', 'node tools/n.mjs'], { cwd: away, env: { ...process.env, NODE_TEST_CONTEXT: undefined, PATH: `${bin}:${process.env.PATH}` }, stdio: 'pipe' }));
  assert.equal(run('node --no-warnings tools/n.mjs'), '42');
  assert.equal(run('node -e "console.log(7)"'), '7');
  writeFileSync(join(home, 'own.mjs'), 'console.log(1)');
  assert.equal(run('node own.mjs'), '1');
  writeFileSync(join(repo, 'tools', 'a.test.mjs'), "import t from 'node:test'; t('a', () => {});");
  writeFileSync(join(repo, 'tools', 'b.test.mjs'), "import t from 'node:test'; t('b', () => {});");
  assert.match(run('node --test --test-name-pattern a tools/a.test.mjs tools/b.test.mjs 2>&1'), /checkout\/tools\/b\.test\.mjs/);
  assert.match(run('node --test tools/a.test.mjs tools/b.test.mjs 2>&1'), /pass 2\b/);
});

test('an unread reason names the module node could not find, which the cut error text loses', async () => {
  const { readByCode, defaultContext } = await import('../src/proof-code-read.mjs');
  const err = "Error: Cannot find module '/x/none.mjs'\n" + 'at y\n'.repeat(5);
  const ctx = defaultContext({ machine: 'm', shell: async () => { throw Object.assign(new Error('/bin/sh exited 1: es/cjs/loader'), { err }); } });
  const r = await readByCode({ readOn: 'm', source: { type: 'command', command: 'node none.mjs', select: 'number' } }, ctx);
  assert.match(r.reason, /Cannot find module '\/x\/none\.mjs'/);
});

test('a command whose brackets were escaped by the tracker is read again without the escapes', async () => {
  const { readByCode, defaultContext, unescapeMarkdown } = await import('../src/proof-code-read.mjs');
  assert.equal(unescapeMarkdown('k\\[j+1\\]\\[1\\]'), 'k[j+1][1]');
  const command = "python3 -c 'k=[[1,2],[3,4]]; print(k\\[1\\]\\[1\\])'";
  const got = await readByCode({ readOn: 'm', source: { type: 'command', command, select: 'number' } }, defaultContext({ machine: 'm' }));
  assert.equal(got.value, 4);
});

test('a command source that pipes an indented python script into the interpreter is read through the real shell', async t => {
  const { readByCode, defaultContext } = await import('../src/proof-code-read.mjs');
  const script = "python3 - <<'PY'\nk = [[1, 2], [3, 4], [5, 6]]\nn = 0\nfor j in range(len(k)):\n    if k[j][1] > 4: break\n    n += 1\nprint(n)\nPY";
  const got = await readByCode({ readOn: 'engine Mac', source: { type: 'command', command: script, select: 'number' } }, defaultContext({ machine: 'engine Mac' }));
  if (got.unread && /python3: not found|command not found/.test(got.reason)) return t.skip('no python3 here');
  assert.equal(got.value, 2);
});

test('a heredoc script whose loop body lost its indent is read again with the body indented', async t => {
  const { readByCode, defaultContext, indentLostBody } = await import('../src/proof-code-read.mjs');
  const command = "python3 - <<'PY'\nk = [[1, 2], [3, 4], [5, 6]]\nfor j in range(len(k)):\nif k[j][1] > 4: break\nprint(j)\nPY";
  const err = 'File "<stdin>", line 3\n    if k[j][1] > 4: break\n    ^^\nIndentationError: expected an indented block after \'for\' statement on line 2';
  assert.equal(indentLostBody(command, err).split('\n')[3], '    if k[j][1] > 4: break');
  assert.equal(indentLostBody('echo hi', err), null);
  assert.equal(indentLostBody(command, 'SyntaxError: x'), null);
  const got = await readByCode({ readOn: 'm', source: { type: 'command', command, select: 'number' } }, defaultContext({ machine: 'm' }));
  if (got.unread && /python3: not found|command not found/.test(got.reason)) return t.skip('no python3 here');
  assert.equal(got.value, 2);
});

test('a process that reads a proof leaves no new of-own folder, a killed one included', async () => {
  const { mkdtempSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const root = mkdtempSync(join(tmpdir(), 'own-count-'));
  const src = new URL('../src/proof-code-read.mjs', import.meta.url).href;
  const code = `import(${JSON.stringify(src)}).then(m => { console.log(m.ownCommandDir()); if (process.env.KILL_ME) process.kill(process.pid, 'SIGKILL'); })`;
  const run = env => spawnSync(process.execPath, ['-e', code], { env: { ...process.env, TMPDIR: root, ...env }, encoding: 'utf8' });
  const first = run({}).stdout.trim();
  const killed = run({ KILL_ME: '1' }).stdout.trim();
  const last = run({}).stdout.trim();
  assert.equal(first, killed);
  assert.equal(first, last);
  assert.equal(readdirSync(root).filter(n => n.startsWith('of-own-')).length, 1);
});

test('a command source gets five minutes to read, not the one minute of a web or GitHub read', async () => {
  const { COMMAND_TIMEOUT, CODE_TIMEOUT, defaultContext } = await import('../src/proof-code-read.mjs');
  assert.ok(COMMAND_TIMEOUT >= 5 * 60_000 && COMMAND_TIMEOUT > CODE_TIMEOUT);
  await assert.rejects(defaultContext({ commandTimeout: 300 }).shell('sleep 3'), /timed out after 300 ms/);
  assert.equal((await defaultContext({ commandTimeout: 5000 }).shell('sleep 1; echo 7')).trim(), '7');
});

const SPEC = { path: 'rows', name: 'title', ok: 'state', is: 'closed', url: 'link' };
const ROWS = { total: 2, rows: [{ title: 'First', state: 'closed', link: 'https://example.com/1' }, { title: 'x'.repeat(200), state: 'open', link: 'javascript:alert(1)' }] };

test('selectItems names each item: ok by true or by the text, a link only when it is http(s), a long name cut', () => {
  const got = selectItems(SPEC, JSON.stringify(ROWS));
  assert.deepEqual(got, { items: [{ name: 'First', ok: true, url: 'https://example.com/1' }, { name: 'x'.repeat(120), ok: false }] });
  const long = selectItems(SPEC, JSON.stringify({ rows: [{ title: 'A', state: 'closed', link: `https://example.com/${'a'.repeat(4000)}` }] }));
  assert.deepEqual(long, { items: [{ name: 'A', ok: true }] }, 'a very long link is left out: a list read carries it');
  const left = selectItems(SPEC, JSON.stringify({ rows: Array.from({ length: 60 }, (_, i) => ({ title: `Row ${i}`, state: i === 59 ? 'open' : 'closed' })) }));
  assert.deepEqual([left.items[0], left.items.length, left.itemsCut], [{ name: 'Row 59', ok: false }, 50, 10], 'a cut list keeps what is still left');
  assert.deepEqual(selectItems({ path: '', name: 'n', ok: 'ok' }, '[{"n":7,"ok":true},{"n":"b","ok":1},{"ok":true}]'), { items: [{ name: '7', ok: true }, { name: 'b', ok: false }], itemsCut: 1 });
  const many = selectItems({ path: '', name: 'n', ok: 'ok' }, JSON.stringify(Array.from({ length: 60 }, (_, i) => ({ n: `i${i}`, ok: true }))));
  assert.deepEqual([many.items.length, many.itemsCut], [50, 10]);
  assert.deepEqual(selectItems(SPEC, '{"rows":[]}'), { items: [] }, 'nothing left is an answer');
  for (const bad of ['plain words', '{"rows":5}', '{}', '{"rows":[{"other":1}]}']) assert.equal(selectItems(SPEC, bad), null, bad);
});

test('one read of the source gives the value and its items; a fault in the items never touches the value', async () => {
  for (const [spec, items] of [[SPEC, 2], [{ ...SPEC, path: 'gone' }, undefined]]) {
    const db = world({ type: 'metric', provider: 'ph', name: 'x', select: 'field:total' }, 'anywhere', undefined, false);
    db.setTypedProof('G', 1, { ...db.lines('G')[0].proof, items: spec });
    // The line as it was written, items and all, whatever the store keeps of them.
    const lines = db.lines.bind(db);
    db.lines = id => lines(id).map(l => ({ ...l, proof: { ...l.proof, items: spec } }));
    let reads = 0;
    const stored = [], add = db.addCheckIns.bind(db);
    db.addCheckIns = (o, n, list) => { stored.push(...list); return add(o, n, list); };
    await checkNow(db, 'G', db.lines('G')[0], { ctx: { ...ctxFor('metric', ROWS), metric: async () => { reads += 1; return JSON.stringify(ROWS); } } });
    assert.equal(reads, 1);
    assert.equal(stored[0].unread, undefined);
    assert.equal(stored[0].value, 2);
    assert.equal(stored[0].items?.length, items);
  }
});

test('a due proof hands its items to the code read', async () => {
  const db = world({ type: 'metric', provider: 'ph', name: 'x', select: 'field:total' });
  const lines = db.lines.bind(db);
  db.lines = id => lines(id).map(l => ({ ...l, proof: { ...l.proof, items: SPEC } }));
  const out = await readDue(db, db.ticket('G'), { sync: async () => null, ctx: ctxFor('metric', ROWS) });
  assert.equal(out.coded[0].checkIn.items.length, 2);
});

test('a ci-check proof asks only for finished runs, so a run still going never leaves its conclusion empty', async () => {
  const asked = [];
  const db = world({ type: 'ci-check', ...CASES['ci-check'].source });
  const ctx = { ...ctxFor('ci-check', CASES['ci-check'].gives), gh: async p => { asked.push(p); return JSON.stringify(CASES['ci-check'].gives); } };
  await readDue(db, db.ticket('G'), { sync: async () => null, ctx });
  assert.match(asked[0], /[?&]status=completed(&|$)/);
});

test('a number command that searches or tests and exits 1 with nothing printed reads as zero', async () => {
  const { readByCode, defaultContext } = await import('../src/proof-code-read.mjs');
  const ctx = defaultContext({ machine: 'engine Mac' });
  const src = command => ({ readOn: 'engine Mac', source: { type: 'command', command, select: 'number' } });
  assert.equal((await readByCode(src('printf "a\\nb\\n" | grep zzz'), ctx)).value, 0);
  assert.equal((await readByCode(src('test 1 -eq 2'), ctx)).value, 0);
  assert.match((await readByCode(src('exit 1'), ctx)).reason, /exited 1 with no output and no error text/);
});

test('a run-list selector that names the run field alone reads the newest run', () => {
  const list = JSON.stringify({ total_count: 1, workflow_runs: [{ conclusion: 'success' }, { conclusion: 'failure' }] });
  assert.equal(selectValue('field:conclusion=success', list), 1);
  assert.equal(selectValue('field:conclusion=failure', list), 0);
  assert.equal(selectValue('field:workflow_runs.1.conclusion=failure', list), 1);
  assert.throws(() => selectValue('field:nothing=x', list), /has no value at nothing/);
  assert.throws(() => selectValue('field:conclusion=success', '{"workflow_runs":[]}'), /has no value at conclusion/);
});
