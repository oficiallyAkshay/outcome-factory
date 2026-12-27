// A cut-off step goes on in its own agent session (adapters/agent/cli.mjs run, adapters/agent/resume.mjs): the session id is on record from the
// init line, a restart sends the resume flag with the handover only, a session that does not start falls back once, and `stops --cold` counts a
// saved session that was left unused with no reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { actWatcher } from '../adapters/agent/stream.mjs';
import { savedStarts } from '../src/stops-cold.mjs';

const sample = readFileSync(new URL('./fixtures/claude-stream.jsonl', import.meta.url), 'utf8');
const ticket = { id: 'T-1', title: 'Do it' };
const init = id => `${JSON.stringify({ type: 'system', subtype: 'init', session_id: id, model: 'm' })}\n`;
const noStart = '{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"session_id":"x","result":"","errors":["No conversation found"]}';

function rig(extra = {}) {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  for (const r of ['r1', 'r2']) db.startRun({ id: r, ticket: 'T-1', job: 'build' });
  const calls = [];
  // The stand-in agent: prints its init line, then is cut (throws) or answers, as `plan` says for each call.
  const plan = [];
  const run = async (cmd, args, o) => {
    calls.push({ args, input: o.input });
    const step = plan.shift() ?? 'answer';
    if (step === 'no-start') return noStart;
    if (step === 'abort') throw Object.assign(new Error('claude was stopped'), { aborted: true });
    if (step === 'plain-fail') throw new Error('claude exited 1: no such session');
    o.onStdout?.(init(step === 'answer' ? 'S-new' : step));
    if (step === 'answer') return extra.preset === 'codex' ? 'RESULT: {"status":"done","result":"x"}' : sample;
    throw Object.assign(new Error('claude was killed'), { code: null });
  };
  const agent = cliAgent({ run, ...extra }, { scratch: mkdtempSync(join(tmpdir(), 'of-sess-')) });
  // A job writes through its fenced handle, which has no `raw` (src/db.mjs forRun): every start here goes through one.
  const job = () => db.forRun('r1', db.run('r1').epoch); // one open run a ticket: r2 has no row, so the fence stands on r1
  const go = runId => agent.run({ db: job(), run: runId, step: { id: 'build' }, index: 'i.md', ticket, outputs: {} });
  const fail = () => plan.push('plain-fail');
  const saved = (run, n = 1) => db.addEntry({ ticket: 'T-1', kind: 'saved', key: `saved:${run}:${n}`, body: { run, cause: 'withdrawn:order', head: null, files: [], leftOut: [], kept: null, commits: [], machine: hostname(), minutes: 2, tokens: 5, whole: true } });
  const goStep = (runId, id) => agent.run({ db: job(), run: runId, step: { id }, index: 'i.md', ticket, outputs: {} });
  return { db, calls, plan, go, goStep, saved, fail };
}

test('the init line of the stream gives its session id to a watcher', () => {
  const got = [];
  const w = actWatcher(() => {}, { onInit: s => got.push(s) });
  w(init('S-1').slice(0, 20)); w(init('S-1').slice(20)); w('{"type":"result"}\n');
  assert.deepEqual(got, [{ sessionId: 'S-1', model: 'm' }]);
});

test('a step cut after its init line goes on in that session in a new run, with the handover only', async () => {
  const r = rig();
  r.plan.push('S-1');
  await assert.rejects(r.go('r1'), /killed/);
  const [s] = r.db.entries('T-1', 'session');
  assert.deepEqual({ ...s.body, folder: undefined }, { run: 'r1', step: 'build', sessionId: 'S-1', machine: hostname(), account: null, folder: undefined });
  r.saved('r1');
  await r.go('r2');
  const c = r.calls.at(-1);
  assert.equal(c.args[c.args.indexOf('--resume') + 1], 'S-1');
  assert.match(c.input, /^Handover from the run that stopped/);
  assert.doesNotMatch(c.input, /Work on ticket/);
  const e = r.db.entries('T-1', 'resumed').at(-1).body;
  assert.equal(e.how, 'session');
  assert.equal(e.session, 'S-1');
  assert.equal(e.why, undefined);
});

test('a resume that does not start falls back once to a new session with the whole prompt, and the entry says why', async () => {
  const r = rig();
  r.plan.push('S-1');
  await assert.rejects(r.go('r1'), /killed/);
  r.saved('r1');
  r.plan.push('no-start');
  await r.go('r2');
  const [first, second] = r.calls.slice(-2);
  assert.ok(first.args.includes('--resume'));
  assert.ok(!second.args.includes('--resume'));
  assert.match(second.input, /Work on ticket T-1/);
  assert.match(second.input, /Handover from the run that stopped/);
  const e = r.db.entries('T-1', 'resumed').at(-1).body;
  assert.equal(e.how, 'handover');
  assert.match(e.why, /session did not start: .*No conversation found|session did not start/);
});

test('a resume that exits before its init line falls back the same way', async () => {
  const r = rig();
  r.plan.push('S-1');
  await assert.rejects(r.go('r1'), /killed/);
  r.saved('r1');
  r.fail();
  await r.go('r2');
  assert.ok(!r.calls.at(-1).args.includes('--resume'));
  assert.match(r.db.entries('T-1', 'resumed').at(-1).body.why, /did not start: claude exited 1/);
});

test('a step cut by a shutdown inside one run goes on in its session, and a second cut goes on in it again', async () => {
  const r = rig();
  r.plan.push('S-1', 'S-1', 'S-1');
  await assert.rejects(r.go('r1'), /killed/);
  await assert.rejects(r.go('r1'), /killed/); // the restart inside the run: session continued, then cut again
  assert.ok(r.calls[1].args.includes('--resume'));
  await assert.rejects(r.go('r1'), /killed/);
  assert.equal(r.calls[2].args[r.calls[2].args.indexOf('--resume') + 1], 'S-1');
  assert.equal(r.db.entries('T-1', 'session').length, 1, 'the same session is on record once');
  r.plan.push('answer');
  await r.go('r1');
  assert.deepEqual(r.db.entries('T-1', 'resumed').map(e => e.body.how), ['session', 'session', 'session']);
});

test('a session whose step ended with an answer or a fatal stop is not continued, and neither is one on a preset with no resume flag', async () => {
  const r = rig();
  r.plan.push('S-1');
  await assert.rejects(r.go('r1'), /killed/);
  r.db.addEntry({ ticket: 'T-1', kind: 'proof', key: 'proof:r1:build:1', body: { run: 'r1', step: 'build', sessionId: 'S-1', isError: false } });
  r.saved('r1');
  await r.go('r2');
  assert.ok(!r.calls.at(-1).args.includes('--resume'));
  const p = rig({ preset: 'codex' });
  p.plan.push('S-2');
  await assert.rejects(p.go('r1'), /killed/);
  p.saved('r1');
  await p.go('r2');
  assert.ok(!p.calls.at(-1).args.includes('--resume'));
  assert.equal(p.db.entries('T-1', 'session').length, 0, 'a text preset has no init line');
});

test('stops --cold counts a saved session left unused with no reason, not one continued or explained', async () => {
  const r = rig();
  r.plan.push('S-1');
  await assert.rejects(r.go('r1'), /killed/);
  r.saved('r1');
  const base = { run: 'r2', saved: 'saved:r1:1', start: null, handover: ['1. Why the run stopped and when: x', '2. What changed since: x', '3. The saved commits and changed files: x', '4. The note files: x', '5. The last message of the session: x'].join('\n'), holds: true };
  const put = (n, body) => r.db.addEntry({ ticket: 'T-1', kind: 'resumed', key: `resumed:r2:${n}`, body: { ...base, ...body } });
  put(1, { how: 'handover' });
  assert.equal(savedStarts(r.db)[0].how, 'cold');
  r.db.raw.prepare('DELETE FROM entries WHERE key=?').run('resumed:r2:1');
  put(2, { how: 'handover', why: 'the step runs on another machine' });
  assert.equal(savedStarts(r.db)[0].how, 'handover');
  r.db.raw.prepare('DELETE FROM entries WHERE key=?').run('resumed:r2:2');
  put(3, { how: 'session', session: 'S-1' });
  assert.equal(savedStarts(r.db)[0].how, 'session');
});

test('a start whose step is not the cut step records why it did not continue the stopped run\'s session, so the count is not cold', async () => {
  const r = rig();
  r.plan.push('S-1');
  await assert.rejects(r.go('r1'), /killed/);
  r.saved('r1');
  await r.goStep('r2', 'review');
  const e = r.db.entries('T-1', 'resumed').at(-1).body;
  assert.equal(e.how, 'handover');
  assert.match(e.why, /step build, not this step/);
  assert.equal(savedStarts(r.db)[0].how, 'handover');
});

test('a start whose rebase rewrote the saved commits and dropped one main already holds still holds the saved work', async () => {
  const { resumeStart } = await import('../adapters/agent/resume.mjs');
  const r = rig();
  r.saved('r1');
  const saved = { key: 'saved:r1:1', at: 1, run: 'r1', head: 'c2', commits: ['c1', 'c2', 'c3'], files: [] };
  const wt = { open: async () => '/x', resumed: () => ({ head: 'n3', rewritten: { from: ['c1', 'c2', 'c3'], to: ['n1', 'n3'] }, brought: [], conflicts: [] }), ancestor: async () => false };
  const out = await resumeStart({ db: r.db, wt, run: 'r2', ticket, saved, copy: () => {} });
  assert.equal(out.entry.body.holds, true);
});

test('a start stopped before the cut session began records why, so an engine shutdown at the start is not cold', async () => {
  const r = rig();
  r.plan.push('S-1');
  await assert.rejects(r.go('r1'), /killed/);
  r.saved('r1');
  r.plan.push('abort');
  await assert.rejects(r.go('r2'), /stopped/);
  const e = r.db.entries('T-1', 'resumed').at(-1).body;
  assert.match(e.why, /stopped before the session began/);
  assert.equal(savedStarts(r.db)[0].how, 'handover');
});

test('a start after several saved stops, the first with no head, names each of them in a resumed record', async () => {
  const r = rig();
  r.db.startRun({ id: 'r3', ticket: 'T-1', job: 'build' });
  r.saved('r1');
  r.saved('r2');
  await r.go('r3');
  const named = r.db.entries('T-1', 'resumed').map(e => e.body.saved).sort();
  assert.deepEqual(named, ['saved:r1:1', 'saved:r2:1']);
  assert.ok(savedStarts(r.db).every(x => x.how !== 'cold'));
});

test('a start that writes its record while a session of the stopped run is cut gives a reason at once, and a continued session drops it', async () => {
  const { resumeStart } = await import('../adapters/agent/resume.mjs');
  const r = rig();
  r.plan.push('S-1');
  await assert.rejects(r.go('r1'), /killed/);
  r.saved('r1');
  const wt = { open: async () => '/x', resumed: () => ({ head: null, brought: [], conflicts: [] }), ancestor: async () => true };
  const out = await resumeStart({ db: r.db, wt, run: 'r2', ticket, saved: { key: 'saved:r1:1', at: r.db.now(), run: 'r1', machine: hostname(), head: null, commits: [], files: [] }, copy: () => {} });
  assert.match(out.entry.body.why, /stopped before the session began/);
  assert.notEqual(savedStarts(r.db)[0].how, 'cold');
  r.db.raw.prepare('DELETE FROM entries WHERE kind=?').run('resumed');
  await r.go('r2');
  const e = r.db.entries('T-1', 'resumed').at(-1).body;
  assert.equal(e.how, 'session');
  assert.equal(e.why, undefined);
});

test('a start after an engine kill whose saved entry has no head and no commits still writes a resumed record naming it', async () => {
  const { ensureResumed } = await import('../adapters/agent/resume.mjs');
  const r = rig();
  r.saved('r1');
  const saved = { key: 'saved:r1:1', at: 1, run: 'r1', cause: 'engine-killed', head: null, commits: [], files: [] };
  const e = ensureResumed({ db: r.db, run: 'r2', ticket, saved });
  assert.equal(e.body.saved, 'saved:r1:1');
  assert.equal(r.db.entries('T-1', 'resumed').length, 1);
  assert.equal(ensureResumed({ db: r.db, run: 'r2', ticket, saved }), null);
  assert.notEqual(savedStarts(r.db)[0].how, 'cold');
});

test('a start in a job whose own record names the stop patches that record, and only a resumed or saved entry is ever rewritten', async () => {
  const r = rig();
  r.plan.push('S-1');
  await assert.rejects(r.go('r1'), /killed/);
  r.saved('r1');
  r.db.addEntry({ ticket: 'T-1', kind: 'resumed', key: 'resumed:r2:1', body: { run: 'r2', saved: 'saved:r1:1', start: null, handover: 'h', how: 'handover', holds: true, notes: 'none' } });
  await r.goStep('r2', 'other');
  const e = r.db.entries('T-1', 'resumed').find(x => x.key === 'resumed:r2:1').body;
  assert.match(e.why, /not this step/);
  assert.equal(e.notes, 'none', 'what the record held stays');
  r.db.addEntry({ ticket: 'T-1', kind: 'note', key: 'n1', body: { text: 'as it was' } });
  assert.equal(r.db.rewriteEntry('n1', { text: 'changed' }), false);
  assert.equal(r.db.entries('T-1', 'note').find(x => x.key === 'n1').body.text, 'as it was');
});
