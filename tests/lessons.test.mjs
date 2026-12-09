// Lessons: the kernel's lesson store, its routes, the planner and review keep, the run package, import and the learning pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { loadConfig } from '../src/config.mjs';
import { createApi } from '../src/api.mjs';
import { importLessons, learn } from '../src/lessons.mjs';
import { runJob } from '../src/runner.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

async function serve(db, opts = {}) {
  const srv = createApi(db, opts).listen(0);
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(r => srv.close(r)) };
}
const post = (base, path, body) => fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body) });

test('the lesson store keeps one row per text, adds each new source, and refuses an unknown status', () => {
  const db = open();
  const id = db.keepLesson({ text: 'Run the tests  before a push', source: 'run-1' });
  assert.equal(db.keepLesson({ text: 'run the tests before a push', source: 'run-2' }), id, 'the same text (case and spaces aside) is the same lesson');
  const [l] = db.lessons();
  assert.deepEqual({ ...l, at: 0, history: [] }, { id, text: 'Run the tests  before a push', scope: 'all', status: 'proposed', runs: ['run-1', 'run-2'], at: 0, history: [] });
  assert.equal(db.setLesson(id, 'kept').status, 'kept');
  assert.equal(db.keepLesson({ text: 'Run the tests before a push', source: 'run-2' }), id);
  assert.equal(db.lessons()[0].status, 'kept', 'a lesson proposed again keeps its status');
  assert.throws(() => db.setLesson(id, 'maybe'));
  assert.equal(db.setLesson('nope', 'kept'), null);
  db.keepLesson({ text: 'Name the repository in each ticket', scope: 'repo:web' });
  assert.deepEqual(db.lessons({ scope: 'repo:web' }).map(l => l.text), ['Name the repository in each ticket']);
  assert.deepEqual(db.lessons({ status: 'kept' }).map(l => l.id), [id]);
});

test('a later import with status kept promotes a text stored as proposed, and a retired text stays retired', () => {
  const db = open();
  const a = db.keepLesson({ text: 'Name the repository in each ticket' });
  const b = db.keepLesson({ text: 'Ask before you spend money' });
  db.setLesson(b, 'retired');
  db.keepLesson({ text: 'Name the repository in each ticket', status: 'kept', source: 'file:a.md' });
  db.keepLesson({ text: 'Ask before you spend money', status: 'kept', source: 'file:a.md' });
  assert.equal(db.lessons().find(l => l.id === a).status, 'kept');
  assert.deepEqual(db.lessons().find(l => l.id === a).history.map(h => h.status), ['proposed', 'kept']);
  assert.equal(db.lessons().find(l => l.id === b).status, 'retired');
});

test('a run reads the kept lessons of its scope: all, its repository and its board', () => {
  const db = open();
  const keep = (text, scope) => db.setLesson(db.keepLesson({ text, scope }), 'kept');
  keep('Everywhere here', 'all'); keep('In web only here', 'repo:web'); keep('In api only here', 'repo:api'); keep('On board A only', 'board:A');
  db.keepLesson({ text: 'Only proposed one' });
  db.setLesson(db.keepLesson({ text: 'Retired one here' }), 'retired');
  assert.deepEqual(db.lessonsFor({ repo: 'web', team: 'A' }).map(l => l.text).sort(), ['Everywhere here', 'In web only here', 'On board A only']);
  assert.deepEqual(db.lessonsFor({ source: 'local' }).map(l => l.text), ['Everywhere here']);
});

test('GET /api/lessons lists lessons by scope and status, and POST /api/lessons/:id keeps or retires one', async () => {
  const db = open();
  const a = db.keepLesson({ text: 'Lesson text A', source: 'run-1' });
  db.keepLesson({ text: 'Lesson text B', scope: 'repo:web' });
  const { base, close } = await serve(db);
  try {
    assert.deepEqual((await (await fetch(`${base}/api/lessons`)).json()).map(l => l.text).sort(), ['Lesson text A', 'Lesson text B']);
    assert.deepEqual((await (await fetch(`${base}/api/lessons?scope=repo:web`)).json()).map(l => l.text), ['Lesson text B']);
    const kept = await post(base, `/api/lessons/${a}`, { status: 'kept' });
    assert.equal(kept.status, 200);
    assert.deepEqual((({ id, status, sources }) => ({ id, status, sources }))(await kept.json()), { id: a, status: 'kept', sources: ['run-1'] });
    assert.deepEqual((await (await fetch(`${base}/api/lessons?status=kept`)).json()).map(l => l.id), [a]);
    assert.equal((await post(base, `/api/lessons/${a}`, { status: 'retired' })).status, 200);
    assert.equal((await post(base, `/api/lessons/${a}`, { status: 'maybe' })).status, 400);
    assert.equal((await post(base, '/api/lessons/none', { status: 'kept' })).status, 404);
  } finally { await close(); }
});

test('the planner keeps the lessons the model returns as proposed lessons', async () => {
  const db = open();
  const agent = { complete: async () => JSON.stringify({ reply: 'ok', lessons: ['Ask before you spend money'] }) };
  const { base, close } = await serve(db, { agent, jobs: ['build'] });
  try {
    const r = await post(base, '/api/planner', { message: 'plan it' });
    assert.deepEqual((await r.json()).lessons, ['Ask before you spend money']);
    assert.deepEqual(db.lessons().map(l => [l.text, l.status, l.scope, l.runs]), [['Ask before you spend money', 'proposed', 'all', ['planner']]]);
  } finally { await close(); }
});

test('lessons import reads each list item and each heading with no list as one kept lesson, once', () => {
  const db = open();
  const dir = new URL('./fixtures/lessons/', import.meta.url).pathname;
  assert.deepEqual(importLessons(db, dir, { scope: 'board:A' }), { found: 5, added: 5 });
  assert.deepEqual(db.lessons().map(l => l.text).sort(), [
    'Name each test after the behaviour.',
    'Run the whole suite before a push.',
    'Ship behind a flag first: A change people can see goes to a test link before it goes live.',
    'Tag each release.',
    'Write the failing test first, then the change. A nested point stays with its item.',
  ]);
  assert.ok(db.lessons().every(l => l.status === 'kept' && l.scope === 'board:A' && l.runs[0].startsWith('file:')));
  assert.deepEqual(importLessons(db, dir), { found: 5, added: 0 }, 'a second import adds nothing');
});

test('a run package carries the kept lessons of its scope, and an agent step that returns lessons keeps them for its run', async () => {
  const db = open();
  const ticket = { id: 'L-1', source: 'test', job: 'review', repo: 'web' };
  db.upsertTicket(ticket);
  db.setLesson(db.keepLesson({ text: 'Kept for web', scope: 'repo:web' }), 'kept');
  db.keepLesson({ text: 'Still proposed', scope: 'repo:web' });
  let seen;
  const agent = { run: async a => { seen = a.lessons; return { status: 'done', result: 'ok', verdict: 'met', lessons: ['Check the evidence, not the stage'] }; } };
  const res = await runJob(db, { run: 'L-1#1', runbook: { id: 'review', steps: [{ id: 'review', kind: 'agent', index: 'review.md' }] }, ticket: db.ticket('L-1'), adapters: { agent } });
  assert.equal(res.state, 'done');
  assert.deepEqual(seen, ['Kept for web']);
  assert.deepEqual(db.lessons({ status: 'proposed', scope: 'repo:web' }).map(l => [l.text, l.runs]).sort(),
    [['Check the evidence, not the stage', ['L-1#1']], ['Still proposed', []]]);
});

test('the agent prompt lists the kept lessons it is given', async () => {
  let input;
  const agent = cliAgent({ preset: 'codex', run: async (cmd, args, o) => { input = o.input; return 'RESULT: done'; } });
  await agent.run({ ticket: { id: 'L-2', title: 'x' }, outputs: {}, lessons: ['Run the tests before a push'] });
  assert.match(input, /Lessons kept from earlier work[^\n]*\n- Run the tests before a push\n/);
});

test('the learning pass reads the runs finished since the last pass and keeps the lessons the agent proposes', async () => {
  const db = open();
  db.upsertTicket({ id: 'P-1', source: 'test', job: 'build', title: 'Add a page' });
  db.startRun({ id: 'P-1#1', ticket: 'P-1', job: 'build' });
  db.setStep('P-1#1', 'build', 'failed', { error: 'tests failed: page.test' });
  db.moveRun('P-1#1', ['running'], 'failed');
  const prompts = [];
  const agent = { complete: async p => { prompts.push(p); return JSON.stringify({ lessons: [{ text: 'Run the page tests before a push', runs: ['P-1#1', 'other'] }] }); } };
  assert.deepEqual(await learn(db, agent), { runs: 1, proposed: 1, refused: [] });
  assert.match(prompts[0], /P-1#1[\s\S]*tests failed: page\.test/);
  assert.deepEqual(db.lessons().map(l => [l.text, l.status, l.runs]), [['Run the page tests before a push', 'proposed', ['P-1#1']]]);
  assert.deepEqual(await learn(db, agent), { runs: 0, proposed: 0, refused: [] }, 'a run is read once');
  assert.equal(prompts.length, 1, 'no finished run, no agent call');
});

test('the learning pass checks a lesson before it proposes it: length, private words, not a duplicate', async () => {
  const db = open();
  db.setLessonRules({ privateWords: ['acme'] });
  db.upsertTicket({ id: 'P-1', source: 'test', job: 'build', title: 'Add a page' });
  db.startRun({ id: 'P-1#1', ticket: 'P-1', job: 'build' });
  db.moveRun('P-1#1', ['running'], 'failed');
  db.keepLesson({ text: 'Run the page tests before a push', status: 'retired' });
  const replies = [[{ text: 'Short' }, { text: 'x'.repeat(301) }, { text: 'Ask Acme before each deploy' }],
    [{ text: 'run the page  tests before a push' }, { text: 'Name the failing test in the error' }]];
  const agent = { complete: async () => JSON.stringify({ lessons: replies.shift() }) };
  const first = await learn(db, agent);
  assert.deepEqual([first.proposed, first.refused.map(x => x.why)], [0, ['too short', 'too long', 'private word']]);
  db.startRun({ id: 'P-1#2', ticket: 'P-1', job: 'build' });
  db.moveRun('P-1#2', ['running'], 'failed');
  const second = await learn(db, agent);
  assert.deepEqual([second.proposed, second.refused.map(x => x.why)], [1, ['duplicate']], 'a retired lesson is not proposed again');
  assert.deepEqual(db.lessons({ status: 'proposed' }).map(l => l.text), ['Name the failing test in the error']);
});

test('the learning schedule is off unless the config sets learn.everyHours', t => {
  const dir = mkdtempSync(join(tmpdir(), 'of-learn-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = join(dir, 'c.json');
  writeFileSync(f, JSON.stringify({ lanes: [{ id: 'main', catchAll: true, slots: 1 }] }));
  assert.equal(loadConfig(f).learn.everyHours, undefined);
  writeFileSync(f, JSON.stringify({ lanes: [{ id: 'main', catchAll: true, slots: 1 }], learn: { everyHours: 24 } }));
  assert.equal(loadConfig(f).learn.everyHours, 24);
  writeFileSync(f, JSON.stringify({ lanes: [{ id: 'main', catchAll: true, slots: 1 }], learn: { every: 24 } }));
  assert.throws(() => loadConfig(f), /every/);
});

test('the lesson route answers in the shape the app reads and takes a changed text', async () => {
  const db = open();
  const id = db.keepLesson({ text: 'Name the repository', scope: 'repo:web', source: 'run-9' });
  const { base, close } = await serve(db);
  try {
    const [l] = await (await fetch(`${base}/api/lessons?scope=repo`)).json();
    assert.deepEqual({ ...l, at: 0, history: [] }, { id, text: 'Name the repository', scope: 'repo', repo: 'web', status: 'proposed', sources: ['run-9'], level: 'review', at: 0, history: [] });
    const changed = await (await post(base, `/api/lessons/${id}`, { text: '  Name the repository in the title  ' })).json();
    assert.deepEqual([changed.text, changed.status], ['Name the repository in the title', 'proposed']);
    assert.equal(changed.id, db.lessonId('Name the repository in the title'), 'an edit re-keys the row to the hash of its text');
    await post(base, `/api/lessons/${changed.id}`, { text: '   ', status: 'kept' });
    assert.deepEqual([db.lessons()[0].text, db.lessons()[0].status], ['Name the repository in the title', 'kept']);
  } finally { await close(); }
});

test('every lesson writer is held to the one rule in db.keepLesson: length, private words, one definition of the same lesson', async () => {
  const db = open();
  db.setLessonRules({ privateWords: ['acme'] });
  assert.equal(db.keepLesson({ text: 'ok' }), null, 'too short');
  assert.equal(db.keepLesson({ text: 'Ask Acme before each deploy' }), null, 'private word');
  assert.equal(db.keepLesson({ text: 'x'.repeat(301) }), null, 'too long');
  // the agent step path
  db.upsertTicket({ id: 'L-9', source: 'test', job: 'review' });
  const agent = { run: async () => ({ status: 'done', result: 'ok', verdict: 'met', lessons: ['ok', 'Ask Acme before each deploy', 'Name the failing test in the error'] }) };
  await runJob(db, { run: 'L-9#1', runbook: { id: 'review', steps: [{ id: 'review', kind: 'agent', index: 'review.md' }] }, ticket: db.ticket('L-9'), adapters: { agent } });
  // the planner path
  const planner = { complete: async () => JSON.stringify({ reply: 'ok', lessons: ['ok', 'Ask Acme before each deploy'] }) };
  const { base, close } = await serve(db, { agent: planner, jobs: ['build'] });
  try { await post(base, '/api/planner', { message: 'plan it' }); } finally { await close(); }
  assert.deepEqual(db.lessons().map(l => l.text), ['Name the failing test in the error']);
  assert.equal(db.keepLesson({ text: ' name the failing  TEST in the error ', source: 'r2' }), db.lessonId('Name the failing test in the error'));
  assert.equal(db.lessons().length, 1);
});

test('the lesson private-word rule is the screen word file, and learn.max is a valid config key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-lw-'));
  try {
    const words = join(dir, 'words.txt');
    writeFileSync(words, '# private\nacme\\s+corp\n');
    writeFileSync(join(dir, 'c.json'), JSON.stringify({ version: 1, screen: { wordsFile: 'words.txt' }, learn: { max: 5 } }));
    const cfg = loadConfig(join(dir, 'c.json'));
    assert.equal(cfg.learn.max, 5);
    const { buildEngine } = await import('../src/engine.mjs');
    const db = open();
    await buildEngine(cfg, { db });
    assert.equal(db.keepLesson({ text: 'Ask Acme  Corp before each deploy' }), null, 'a line of the screen word file refuses the lesson');
    assert.ok(db.keepLesson({ text: 'Name the failing test in the error' }));
    writeFileSync(words, 'deploy\n'); // read at each check
    assert.equal(db.keepLesson({ text: 'Ask the team before each deploy' }), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a lesson edit is held to the one rule: private word, too long, duplicate text are refused with 400; the id follows the text', async () => {
  const db = open();
  db.setLessonRules({ privateWords: ['acme'] });
  const a = db.keepLesson({ text: 'Name the repository in the title' });
  db.keepLesson({ text: 'Run the tests before a push' });
  const { base, close } = await serve(db);
  try {
    for (const text of ['Ask Acme before each deploy', 'x'.repeat(301), 'run the TESTS before a push'])
      assert.equal((await post(base, `/api/lessons/${a}`, { text })).status, 400, text.slice(0, 20));
    assert.equal(db.lessons().find(l => l.id === a).text, 'Name the repository in the title', 'a refused edit stores nothing');
    assert.equal((await post(base, `/api/lessons/${a}`, { text: 'Name the repository first' })).status, 200);
    assert.equal(db.lessons().some(l => l.id === a), false);
    assert.equal(db.keepLesson({ text: 'Name the repository in the title' }), a, 'the old text is a new lesson again');
    assert.equal(db.lessons().length, 3);
  } finally { await close(); }
});

test('of lessons import holds the private-word file of the config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-less-'));
  try {
    writeFileSync(join(dir, 'words.txt'), 'acme\n');
    mkdirSync(join(dir, 'notes'));
    writeFileSync(join(dir, 'notes', 'a.md'), '- Ask Acme before each deploy\n- Name the failing test in the error\n');
    writeFileSync(join(dir, 'of.config.json'), JSON.stringify({ screen: { wordsFile: 'words.txt' } }));
    const out = execFileSync(process.execPath, [join(import.meta.dirname, '..', 'bin', 'of.mjs'), 'lessons', 'import', join(dir, 'notes'), '--config', join(dir, 'of.config.json')], { encoding: 'utf8' });
    assert.match(out, /1 new/);
    assert.deepEqual(open(join(dir, 'state', 'work.db')).lessons().map(l => l.text), ['Name the failing test in the error']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
