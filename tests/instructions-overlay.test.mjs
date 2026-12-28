import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { composeIndex, scanIndex, shippedLines, checkInstructions, sentCounts, SHIPPED, LOCAL_HEADING } from '../src/instructions.mjs';
import { build } from '../scripts/shipped-lines.mjs';

const shipped = file => readFileSync(join(SHIPPED, file), 'utf8');
// build.md and review.md carry the shared owner-question rules after their own text (src/instructions.mjs PARTS).
const given = file => (file === 'build.md' ? `${shipped(file).trimEnd()}\n\n${shipped('owner-question.md').trimEnd()}\n` : shipped(file));
const real = t => t.split('\n').filter(l => l.trim());
const board = (name, text) => {
  const home = mkdtempSync(join(tmpdir(), 'of-ovl-')), dir = join(home, 'index');
  mkdirSync(dir);
  if (text != null) writeFileSync(join(dir, name), text);
  return { home, dir, file: join(dir, name) };
};
// One agent step on a board folder; returns the prompt the agent got and the database.
async function step({ home, name = 'build.md', budget, body = 'the ticket', db = open() }) {
  let prompt;
  const run = async (cmd, args, { input }) => { prompt = input; return 'RESULT: {"status":"done","result":"ok"}'; };
  const agent = cliAgent({ preset: 'codex', run, home, ...(budget && { promptBudget: budget }) });
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  await agent['run']({ db, run: 'r1', step: { 'id': 'make' }, index: `index/${name}`, ticket: { 'id': 'T-1', title: 'Do it', body }, outputs: {} });
  return { prompt, db };
}
const alarm = (db, key) => db.alarms().find(a => a.key === `engine:${key}`)?.text;

test('a board file that lacks shipped lines and holds a local line gives every shipped line and the local line, also read-only', async () => {
  const b = board('build.md', '# Build\n\n## Mine\nOnly merge on Tuesdays.\n');
  chmodSync(b.file, 0o444); chmodSync(b.dir, 0o555);
  try {
    const { prompt } = await step(b);
    for (const l of real(shipped('build.md'))) assert.ok(prompt.includes(l), `missing shipped line: ${l.slice(0, 60)}`);
    assert.ok(prompt.includes(`${LOCAL_HEADING}\n## Mine\nOnly merge on Tuesdays.`));
    assert.ok(prompt.indexOf(LOCAL_HEADING) > prompt.indexOf(real(shipped('build.md')).at(-1)), 'the local lines come after the base');
  } finally { chmodSync(b.dir, 0o755); }
});

test('with no board file or an empty one the base is given alone; a full old copy repeats nothing', () => {
  const none = composeIndex({ file: board('build.md', null).file });
  assert.equal(none.text, given('build.md'));
  assert.equal(composeIndex({ file: board('build.md', '').file }).text, given('build.md'));
  const full = composeIndex({ file: board('build.md', `${shipped('build.md')}\nOne more local line here.\n`).file });
  assert.deepEqual(full.ownLines, ['One more local line here.']);
  assert.equal(full.text.split('\n').filter(l => l === real(shipped('build.md'))[2]).length, 1);
});

test('a file outside an index folder, or with no shipped file of its name, is read as it is', () => {
  const home = mkdtempSync(join(tmpdir(), 'of-ovl-'));
  writeFileSync(join(home, 'build.md'), 'plain\n');
  assert.equal(composeIndex({ file: join(home, 'build.md') }).text, 'plain\n');
  const b = board('mine.md', 'my own file\n');
  assert.equal(composeIndex({ file: b.file }).text, 'my own file\n');
});

test('a line only an older release shipped is not given; an edited copy of a shipped line is given and raises one alarm', async () => {
  const list = shippedLines(), name = 'build.md', now = new Set(real(shipped(name)));
  const old = list[name].find(l => !now.has(l) && !l.startsWith('#') && l.split(' ').length > 6 && !shipped(name).includes(l));
  assert.ok(old, 'history holds a retired build line');
  const cur = real(shipped(name)).find(l => !l.startsWith('#') && l.split(' ').length > 10);
  const edit = `${cur} Also on weekends.`;
  const b = board(name, `${old}\n${edit}\nA wholly new local rule of my own.\n`);
  const { prompt, db } = await step(b);
  assert.ok(!prompt.includes(old), 'the retired line is gone');
  assert.ok(prompt.includes(edit), 'the edited copy is given');
  const text = alarm(db, 'instructions-edited');
  assert.match(text, /Keep it, rewrite it or delete it/);
  assert.ok(text.includes(JSON.stringify(edit)) && text.includes(JSON.stringify(cur)) && text.includes('index/build.md'));
  assert.ok(!text.includes('wholly new'));
  await step({ ...b, db });
  assert.equal(alarm(db, 'instructions-edited'), text, 'told once: the text is the same');
  writeFileSync(b.file, `${cur}\n`);
  await step({ ...b, db });
  assert.equal(alarm(db, 'instructions-edited'), undefined, 'the alarm clears when no file holds one');
});

test('a board file that cannot be read gives the base and one alarm that names it', async () => {
  const b = board('build.md', null);
  mkdirSync(b.file); // a folder where the file should be: reading it fails
  const { prompt, db } = await step(b);
  assert.ok(prompt.includes(real(shipped('build.md'))[0]));
  assert.match(alarm(db, 'instructions-unreadable'), /index\/build\.md cannot be read/);
});

test('the prompt budget cuts the other inputs and never the instruction text', async () => {
  const b = board('build.md', '## Mine\nA local line that stays.\n');
  const { prompt } = await step({ ...b, budget: 3000, body: 'x'.repeat(50_000) });
  assert.ok(prompt.includes('A local line that stays.'));
  for (const l of real(shipped('build.md'))) assert.ok(prompt.includes(l));
  assert.ok(!prompt.includes('x'.repeat(100)), 'the ticket text is cut to nothing, the rules are not');
});

test('every line of every shipped template is in the list of shipped lines', () => {
  const list = shippedLines();
  for (const f of readdirSync(SHIPPED).filter(n => n.endsWith('.md'))) {
    const have = new Set(list[f]);
    for (const l of shipped(f).split('\n').map(x => x.trimEnd()).filter(x => x.trim())) assert.ok(have.has(l), `${f}: not in shipped-lines.json (run node scripts/shipped-lines.mjs): ${l.slice(0, 80)}`);
  }
});

test('the list builder only adds and leaves out a line the leak scan refuses', () => {
  const revs = { c1: 'one line here\nsecret zebra word\n', c2: 'one line here\ntwo line here\n' };
  const read = (...a) => a[0] === 'log' ? 'c1\nc2\n' : a[0] === 'ls-tree' ? 'template/index/a.md\n' : revs[a[1].split(':')[0]];
  process.env.OF_LEAK_WORDS = 'zebra';
  try {
    const { list, left } = build({ 'a.md': ['kept earlier line'] }, { read });
    assert.deepEqual(list['a.md'], ['kept earlier line', 'one line here', 'two line here']);
    assert.equal(left.length, 1);
    assert.match(left[0], /a\.md: private word/);
  } finally { delete process.env.OF_LEAK_WORDS; }
});

test('instructions check counts a step with no record, no steps, and sums the records', async () => {
  const empty = open();
  assert.ok(checkInstructions(empty) > 0, 'no steps at all');
  const b = board('build.md', 'My local rule line.\n');
  const { db } = await step(b);
  assert.equal(checkInstructions(db), 0, 'a step whose prompt holds every line');
  const bare = open();
  bare.upsertTicket({ id: 'T-2', source: 't', job: 'build' });
  bare.startRun({ id: 'r2', ticket: 'T-2', job: 'build' });
  bare.recordInputs('r2', 'make', { rules: 'some rules' });
  assert.equal(checkInstructions(bare), 1, 'a step with an index file and no record');
  const bad = open();
  bad.upsertTicket({ id: 'T-3', source: 't', job: 'build' });
  bad.startRun({ id: 'r3', ticket: 'T-3', job: 'build' });
  bad.recordInputs('r3', 'make', { rules: 'x', instructions: JSON.stringify({ shippedMissing: 2, localMissing: 1, older: 0, editedNoAlarm: 1 }) });
  assert.equal(checkInstructions(bad), 4);
  const none = mkdtempSync(join(tmpdir(), 'of-ovl-'));
  assert.ok(checkInstructions(db, { shipped: none }) > 0, 'an empty list of shipped lines');
});

test('a clean board scans clean; init writes no copy of the shipped index files', () => {
  assert.deepEqual(scanIndex(board('build.md', null).dir), { edited: [], unreadable: [] });
  const dir = join(mkdtempSync(join(tmpdir(), 'of-init-')), 'cfg');
  execFileSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'of.mjs'), 'init', dir], { encoding: 'utf8', env: { ...process.env, LINEAR_API_KEY: '' } });
  assert.deepEqual(readdirSync(dir).includes('index') ? readdirSync(join(dir, 'index')) : [], []);
  assert.ok(readdirSync(dir).includes('runbooks'));
});

const record = (db, run, id) => JSON.parse(String(db.blob(db.instructionSteps(0).find(s => s.run === run && s.step === id).record).data));

test('a step records the four counts of the text it was sent, also when rows are emptied, and the check reads them back', async () => {
  const name = 'build.md', cur = real(shipped(name)).find(l => !l.startsWith('#') && l.split(' ').length > 10);
  const clean = await step(board(name, 'My local rule line.\n'));
  assert.deepEqual(record(clean.db, 'r1', 'make'), { shippedMissing: 0, localMissing: 0, older: 0, editedNoAlarm: 0 });
  assert.equal(checkInstructions(clean.db), 0);
  const edited = await step(board(name, `${cur} Also on weekends.\n`));
  assert.deepEqual(record(edited.db, 'r1', 'make'), { shippedMissing: 0, localMissing: 0, older: 0, editedNoAlarm: 0 }, 'an edit with its alarm up is not a fault');
  // Rows emptied (the files hold the bytes): the record still reads back.
  const emptied = open(join(mkdtempSync(join(tmpdir(), 'of-ovl-')), 'e.db'));
  emptied.emptyRows({});
  await step({ ...board(name, 'My local rule line.\n'), db: emptied });
  assert.equal(record(emptied, 'r1', 'make').shippedMissing, 0);
  assert.equal(checkInstructions(emptied), 0);
  // Counts above 0: a text with a missing line, an old line and an edit nobody was told of.
  const bad = open();
  bad.upsertTicket({ id: 'T-4', source: 't', job: 'build' });
  bad.startRun({ id: 'r4', ticket: 'T-4', job: 'build' });
  const c = composeIndex({ file: board(name, `${cur} Also on weekends.\n`).file }), list = { [name]: [...c.base, 'a retired shipped line here'] };
  bad.recordInputs('r4', 'make', { rules: 'x', instructions: JSON.stringify(sentCounts(`${c.base.slice(1).join('\n')}\na retired shipped line here\n${c.ownLines.join('\n')}`, c, { name, list })) });
  assert.deepEqual(record(bad, 'r4', 'make'), { shippedMissing: 1, localMissing: 0, older: 1, editedNoAlarm: 1 });
  assert.equal(checkInstructions(bad), 3);
});

test('a step whose index file the engine does not ship still records its counts', async () => {
  const { db } = await step({ ...board('mine.md', 'my own file\n'), name: 'mine.md' });
  assert.deepEqual(record(db, 'r1', 'make'), { shippedMissing: 0, localMissing: 0, older: 0, editedNoAlarm: 0 });
  assert.equal(checkInstructions(db), 0);
});
