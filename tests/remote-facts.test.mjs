// A step on another machine reads the board facts it names (src/facts.mjs): the engine reads them, read only, and gives them in the
// prompt. A review on a Railway cell that needs the status and one outcome's runs gets them and finishes there; a request for a token,
// a secret or the whole settings file is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { readFacts, factsText, SETTINGS } from '../src/facts.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { CELL } from '../src/burst.mjs';
import { remember, forget } from '../src/secrets.mjs';

const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd, encoding: 'utf8' });
const LEAK = 'tok-9f8e7d6c5b4a-made-up';

function board() {
  const db = open(':memory:', { now: () => 1e12 });
  db.upsertTicket({ id: 'O-1', source: 'test', job: 'outcome', title: 'An outcome', repo: 'r' });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'review', repo: 'r', title: 'Review it', parent: 'O-1', body: 'Check the outcome.' });
  db.upsertTicket({ id: 'T-2', source: 'test', job: 'build', repo: 'r', title: 'Build it', parent: 'O-1' });
  assert.ok(db.startRun({ id: 'T-2#1', ticket: 'T-2', job: 'build', lane: 'x', owner: 'me' }));
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'review', lane: 'x', owner: 'me' }));
  return db;
}
const settings = { remoteSlots: { cmd: ['runner'], slots: 2, timeoutMin: 60, token: LEAK }, burst: { cells: 2, maxCells: 4, railway: { token: { vault: 'v', item: 'i', field: 'f' } } }, model: 'm' };

test('status, alarms, cells, an outcome with its runs and named settings are read', () => {
  const db = board();
  db.alarm({ key: 'engine:test', text: 'a made-up alarm' });
  const { text, refused } = readFacts(['status', 'alarms', 'cells', 'outcome:O-1', 'ticket:T-1', 'settings:remoteSlots.slots,burst.maxCells'], { db, settings });
  assert.deepEqual(refused, []);
  assert.match(text, /^status: .*"stages"/m);
  assert.match(text, /a made-up alarm/);
  assert.match(text, /^cells: .*"railway":\[\]/m);
  const o = JSON.parse(/^outcome O-1: (.*)$/m.exec(text)[1]);
  assert.deepEqual(o.children.map(c => c.id).sort(), ['T-1', 'T-2']);
  assert.deepEqual(o.runs.map(r => r.id).sort(), ['T-1#1', 'T-2#1'], 'the runs of the outcome and its children');
  assert.match(text, /^setting remoteSlots.slots: 2$/m);
  assert.match(text, /^setting burst.maxCells: 4$/m);
});

test('a token, a secret, a key, a password, the whole settings file and any other name are refused, and nothing of them is read', () => {
  const db = board();
  const asked = ['settings:remoteSlots.token', 'settings:burst.railway.token', 'settings:*', 'settings:', 'settings:all', 'settings:remoteSlots.cmd', 'settings:model.apiKey', 'settings:remoteSlots.password', 'env', 'config', 'ticket:no/such', 'ticket:NOPE-1', 'secrets:OP'];
  const { text, refused } = readFacts(asked, { db, settings });
  assert.deepEqual(refused.map(r => r.name), ['settings:remoteSlots.token', 'settings:burst.railway.token', 'settings:*', 'settings:', 'settings:all', 'settings:remoteSlots.cmd', 'settings:model.apiKey', 'settings:remoteSlots.password', 'env', 'config', 'ticket:no/such', 'ticket:NOPE-1', 'secrets:OP']);
  assert.ok(!text.includes(LEAK) && !/runner/.test(text), 'no value of them is in the text');
  assert.match(text, /whole settings file is never given/);
  assert.match(text, /token, a secret, a key or a password is never given/);
  // A readable setting whose own keys name a secret loses them.
  const got = readFacts(['settings:remoteSlots.guard'], { db, settings: { remoteSlots: { guard: { loadPerCore: 1, apiToken: LEAK } } } }).text;
  assert.ok(got.includes('loadPerCore') && !got.includes(LEAK));
  assert.ok(SETTINGS.every(s => !/token|secret|key|password/i.test(s)));
});

test('the answer is masked like each other text that leaves', () => {
  const db = board();
  remember(LEAK);
  try {
    db.alarm({ key: 'engine:leak', text: `the login ${LEAK} failed` });
    const { text } = readFacts(['alarms'], { db });
    assert.ok(!text.includes(LEAK));
    assert.match(text, /\[secret\]/);
  } finally { forget(); }
});

test('no facts, no text', () => assert.equal(factsText(undefined, { db: board() }), ''));

test('a step with no facts key, run for a ticket, gets status, alarms and its own ticket; facts [] asks for none', () => {
  const db = board(), t = factsText(undefined, { db, ticket: 'T-1' });
  assert.match(t, /^status: /m);
  assert.match(t, /^alarms: /m);
  assert.match(t, /^ticket T-1: /m);
  assert.equal(factsText([], { db, ticket: 'T-1' }), '');
});

// The step on a Railway cell: the job runner gets the facts in its prompt, and the review ends done there.
function rig(facts) {
  const root = mkdtempSync(join(tmpdir(), 'of-facts-test-')), origin = join(root, 'origin.git'), repo = join(root, 'repo'), seen = join(root, 'prompt.txt');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin); sh(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n'); sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  const cmd = join(root, 'runner.mjs');
  writeFileSync(cmd, `import { readFileSync, writeFileSync } from 'node:fs';
const p = readFileSync(0, 'utf8'); writeFileSync(process.env.FAKE_PROMPT, p);
process.stdout.write('RESULT: {"status":"done","result":"every line is met","commit":null}\\n');`);
  const db = board();
  db.kv(`${CELL}cell-1`, JSON.stringify({ id: 'cell-1', state: 'up', url: 'https://cell-1.example.invalid', startedAt: 1, upAt: 1, idleSince: null, run: 'T-1#1' }));
  db.kv(`${PLACE}T-1#1`, 'burst:cell-1');
  const local = async (c, args, o) => { if (c !== 'git') throw new Error(`ran here: ${c}`); return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: o?.cwd, encoding: 'utf8' }); };
  const agent = cliAgent({ factsText, repo, worktrees: join(root, 'wt'), base: 'origin/main', run: local, git: local, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: [process.execPath, cmd], slots: 1, repos: ['r'] }, burst: { cells: 2, maxCells: 4 } });
  const saved = process.env.FAKE_PROMPT; process.env.FAKE_PROMPT = seen;
  const go = () => agent.run({ db, run: 'T-1#1', step: { id: 's1', facts }, ticket: db.ticket('T-1'), outputs: {} });
  return { go, seen: () => (existsSync(seen) ? readFileSync(seen, 'utf8') : null), done: () => { if (saved === undefined) delete process.env.FAKE_PROMPT; else process.env.FAKE_PROMPT = saved; } };
}

test('a review on a Railway cell that needs the status and one outcome\'s runs gets them and finishes there', async () => {
  const r = rig(['status', 'outcome:O-1', 'settings:burst.maxCells']);
  try {
    const out = await r.go();
    assert.equal(out.status, 'done', 'it finished on the cell: no question, no run here');
    const prompt = r.seen();
    assert.match(prompt, /Board facts the engine read for this step/);
    assert.match(prompt, /^status: .*"stages"/m);
    assert.match(prompt, /^outcome O-1: .*"T-2#1"/m);
    assert.match(prompt, /^setting burst.maxCells: 4$/m);
  } finally { r.done(); }
});

test('the same step asking for a token, a secret or the whole settings file gets the refusal and no value', async () => {
  const r = rig(['settings:*', 'settings:burst.railway.token', 'status']);
  try {
    assert.equal((await r.go()).status, 'done');
    const prompt = r.seen();
    assert.match(prompt, /settings:\*: refused: the whole settings file is never given/);
    assert.match(prompt, /settings:burst.railway.token: refused/);
    assert.match(prompt, /^status: /m);
  } finally { r.done(); }
});
