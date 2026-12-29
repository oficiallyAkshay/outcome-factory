// outcome-factory releases check --culprits: each part of the count, on stored answers (src/culprit-count.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countCulprits, culpritCount, KEY, READ_GAP_MS } from '../src/culprit-count.mjs';
import { open } from '../src/db.mjs';

const NOW = Date.parse('2026-12-23T12:00:00Z'), H = 3_600_000, at = ms => new Date(NOW - ms).toISOString();
const A = 'a'.repeat(40), B = 'b'.repeat(40), P = 'p'.repeat(40);
// A stored GitHub: `files`, `born`, `red` (failed gate runs), `ok`/`ko` (culprit runs), and the answer, pass and range of each failed commit.
function stored(over = {}) {
  const s = { files: ['gate.yml', 'culprit.yml'], born: at(48 * H), red: [{ head_sha: A, created_at: at(5 * H) }], ok: [{ id: 1, display_title: `culprit of ${A}`, created_at: at(4 * H) }], ko: [],
    jobs: { 1: [{ id: 11, name: 'culprit' }] }, notes: { 11: [{ title: 'broken-by', message: JSON.stringify({ failed: A, culprit: B, pull: 5, check: 'x' }) }] },
    pass: { head_sha: P }, range: [{ sha: B }, { sha: A }], ...over };
  const calls = [];
  const read = async path => {
    calls.push(path);
    if (path === 'contents/.github/workflows') return s.files.map(name => ({ name }));
    if (path.startsWith('commits?path=')) return [{ commit: { committer: { date: at(1 * H) } } }, { commit: { committer: { date: s.born } } }];
    if (path.includes('culprit.yml/runs')) return { workflow_runs: path.endsWith('success') ? s.ok : s.ko };
    if (path.includes('gate.yml/runs') && path.includes('status=failure')) return { workflow_runs: s.red };
    if (path.includes('gate.yml/runs') && path.includes('head_sha=')) return { workflow_runs: s.red.filter(r => path.includes(`head_sha=${r.head_sha}`)) };
    if (path.includes('gate.yml/runs') && path.includes('status=success')) return { workflow_runs: s.pass ? [s.pass] : [] };
    const jobs = /actions\/runs\/(\d+)\/jobs/.exec(path); if (jobs) return { jobs: s.jobs[jobs[1]] ?? [] };
    const notes = /check-runs\/(\d+)\/annotations/.exec(path); if (notes) return s.notes[notes[1]] ?? [];
    if (path.startsWith('compare/')) return { commits: s.range };
    throw new Error(`unexpected read ${path}`);
  };
  return { read, calls, s };
}
const count = over => countCulprits(stored(over).read, NOW);
const note = m => ({ 11: [{ title: 'broken-by', message: JSON.stringify(m) }] });

test('a repository with no culprit workflow counts 1; a week with no failed gate run to judge counts 0', async () => {
  assert.equal(await count({ files: ['gate.yml'] }), 1);
  assert.equal(await count({ red: [], ok: [] }), 0, 'nothing judged');
  assert.equal(await count({ red: [{ head_sha: A, created_at: at(1 * H) }], ok: [] }), 0, 'a failure not yet due (within 90 minutes) is not judged');
  assert.equal(await count({ red: [{ head_sha: A, created_at: at(10 * 24 * H) }], ok: [] }), 0, 'older than 7 days is not judged');
  assert.equal(await count({ born: at(1 * H), red: [{ head_sha: A, created_at: at(5 * H) }], ok: [] }), 0, 'before the workflow existed is not judged');
});

test('an answer naming a commit of the range counts 0; one naming another commit, or answering another failure, counts 1', async () => {
  assert.equal(await count(), 0);
  assert.equal(await count({ range: [{ sha: A }] }), 1, 'the named commit is not between the pass and the failure');
  assert.equal(await count({ notes: note({ failed: B, culprit: B }) }), 1, 'the answer is for another failed commit');
  assert.equal(await count({ pass: null }), 1, 'no gate pass before the failure to compare with');
});

test('"did not repeat" counts 0; a missing run, job or annotation, or a failed culprit run, counts 1', async () => {
  assert.equal(await count({ notes: note({ failed: A, culprit: 'did not repeat' }) }), 0);
  assert.equal(await count({ ok: [] }), 1, 'no successful culprit run');
  assert.equal(await count({ ok: [], ko: [{ id: 1, display_title: `culprit of ${A}`, created_at: at(4 * H) }] }), 1, 'a culprit run that failed gave no answer');
  assert.equal(await count({ jobs: { 1: [{ id: 11, name: 'plan' }] } }), 1, 'no job named culprit');
  assert.equal(await count({ notes: { 11: [{ title: 'other', message: '{}' }] } }), 1, 'no broken-by annotation');
  assert.equal(await count({ notes: { 11: [{ title: 'broken-by', message: 'not json' }] } }), 1);
});

test('the count is the sum over the judged commits, at most 30', async () => {
  const red = [A, B].map(sha => ({ head_sha: sha, created_at: at(5 * H) }));
  assert.equal(await count({ red }), 1, 'one of two failed commits has no answer');
  const many = Array.from({ length: 40 }, (_, i) => ({ head_sha: String(i).padStart(40, 'f'), created_at: at(5 * H) }));
  assert.equal(await count({ red: many, ok: [] }), 30, 'at most 30 judged');
});

test('a call inside 30 minutes prints the stored number and reads nothing; a later one reads again; a failed read stores nothing', async () => {
  const db = open(':memory:'), s = stored();
  assert.equal(await culpritCount(db, s.read, NOW), 0);
  const n = s.calls.length;
  s.s.files = ['gate.yml'];
  assert.equal(await culpritCount(db, s.read, NOW + READ_GAP_MS - 1), 0, 'the stored number');
  assert.equal(s.calls.length, n, 'no read');
  assert.equal(await culpritCount(db, s.read, NOW + READ_GAP_MS), 1, 'read again');
  await assert.rejects(culpritCount(db, async () => { throw new Error('HTTP 502'); }, NOW + 3 * READ_GAP_MS));
  assert.equal(JSON.parse(db.kv(KEY)).n, 1, 'the failed read changed nothing');
  db.close();
});

test('"repaired" counts 0, as "did not repeat" does', async () => {
  assert.equal(await count({ notes: note({ failed: A, culprit: 'repaired' }) }), 0);
});

test('a failed commit whose own gate run was run again and no longer failed counts 0, with no answer', async () => {
  const st = stored({ ok: [], ko: [{ id: 2, display_title: `culprit of ${A}`, created_at: at(4 * H) }], red: [{ head_sha: A, created_at: at(5 * H), conclusion: 'success' }] });
  st.s.red = [{ head_sha: A, created_at: at(5 * H) }];
  const read = async p => (p.includes('head_sha=') ? { workflow_runs: [{ head_sha: A, created_at: at(5 * H), conclusion: 'success' }] } : st.read(p));
  assert.equal(await countCulprits(read, NOW), 0);
});

test('failed commits from before the workflow first answered are not counted, and the reason is recorded', async () => {
  const notes = [], old = { head_sha: B, created_at: at(30 * H) };
  const st = stored({ red: [{ head_sha: A, created_at: at(5 * H) }, old] });
  assert.equal(await countCulprits(st.read, NOW, t => notes.push(t)), 0, 'B has no answer and is from before the first answer');
  assert.equal(notes.length, 1);
  assert.match(notes[0], /not counted: 1 failed main gate run/);
  const after = stored({ red: [{ head_sha: A, created_at: at(5 * H) }, { head_sha: B, created_at: at(4.5 * H) }] });
  assert.equal(await countCulprits(after.read, NOW), 1, 'a failed commit after the first answer with no answer still counts');
});

test('an answer written before the clamp is read as before, and a run with no answer is flagged', async () => {
  assert.equal(await count({}), 0, 'a written answer naming a commit of the range');
  assert.equal(await count({ ok: [] }), 1, 'a failed run with no culprit run');
  assert.equal(await count({ notes: {} }), 1, 'a culprit run that wrote no annotation');
  // The answer the clamp gives: the oldest commit after the pass (here the only one), or the failed commit itself.
  assert.equal(await count({ notes: note({ failed: A, culprit: A, pull: null, check: 'x' }), range: [{ sha: A }] }), 0);
  assert.equal(await count({ notes: note({ failed: A, culprit: P, pull: null, check: 'x' }), range: [{ sha: A }] }), 1, 'the pass itself is outside the range');
});
