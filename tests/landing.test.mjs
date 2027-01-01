// The agent that writes a change also lands it (src/landing.mjs): what it is told, and what the check of the landing does with each state
// of the pull request. The runs under an older runbook, which had the engine push and merge, reach their agent by themselves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { arm, disarmEnded } from '../src/auto-merge.mjs';
import { open } from '../src/db.mjs';
import { rewriteDue } from '../src/rewrite-due.mjs';
import { createController } from '../src/controller.mjs';
import { runJob, executeRun } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { ask, answer, giveInstructions } from '../src/questions.mjs';
import { settleStrays } from '../src/strays.mjs';
import { NO_CHANGE } from '../adapters/github.mjs';
import { sendBackPrompt } from '../adapters/agent/cli.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { LAND_MARK, HOLD_MARK, LAND, mergesOf, onlyLands, landingState, holdLanding, QUIET_MS, KEEP_ON_PR } from '../src/landing.mjs';
import { landTo } from '../src/landing-step.mjs';

const SHIPPED = JSON.parse(readFileSync(new URL('../template/runbooks/build.json', import.meta.url), 'utf8'));
// The end of the build runbook as boards stored it while the engine pushed and merged.
const OLD = { id: 'build', steps: [
  { id: 'make', kind: 'agent', index: 'index/build.md', retries: 1 },
  { id: 'push', kind: 'code', run: 'github.push', retries: 1, onFail: 'make', maxRedo: 2 },
  { id: 'pr', kind: 'code', run: 'github.pr.open', retries: 1 },
  { id: 'arm', kind: 'code', run: 'github.pr.arm', retries: 1 },
  { id: 'merged', kind: 'wait', until: 'github.pr.merged', onConflict: 'make', maxRedo: 2 },
  { id: 'report', kind: 'code', run: 'tracker.comment' },
] };
const PR = (more = {}) => ({ state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: [], cancelled: [] }, branch: branchFor('A-1'), head: 'h1', ...more });

// A board with one hub, and an agent whose turns are the functions of `turns` (each gets the call and the world; the last one repeats).
function world({ turns = [() => {}], prs = {}, differs = true, ticket = {} } = {}) {
  let t = 1_800_000_000_000;
  const w = { prs, differs, calls: [], engine: [], comments: [], deleted: [], closed: [] };
  const db = w.db = open(':memory:', { now: () => t });
  const never = name => async () => { w.engine.push(name); };
  const hub = w.hub = { slug: 'o/r', findPr: async b => { const e = Object.entries(prs).find(([, p]) => p.state === 'open' && p.branch === b); return e ? { number: Number(e[0]), url: '', body: '' } : null; },
    pr: async n => prs[n] ?? null, prState: async n => prs[n]?.state ?? null, checks: async () => ({}), changed: async () => w.differs, changedFiles: async () => w.files ?? ['src/a.mjs'], files: async () => w.files ?? ['src/a.mjs'],
    localHead: async () => w.tip ?? null, branchFacts: async b => ({ tip: null, prs: Object.entries(prs).filter(([, p]) => p.branch === b).map(([n, p]) => ({ number: Number(n), state: p.state.toUpperCase(), head: p.head })) }),
    failedTests: async () => [{ name: 'adds two', file: 'tests/a.test.mjs' }], failedLog: async () => 'expected 4, got 5', deleteBranch: async b => { w.deleted.push(b); },
    closePr: async (n, text) => { w.closed.push([n, text]); prs[n].state = 'closed'; }, openPrs: async () => Object.entries(prs).filter(([, p]) => p.state === 'open').map(([n, p]) => ({ number: Number(n), head: p.branch })),
    push: never('push'), openPr: never('openPr'), merge: never('merge'), armMerge: never('armMerge'), updateBranch: never('updateBranch'), rerunFailed: never('rerunFailed') };
  const agent = { limitMs: s => (s.lands ? 7_200_000 : 1_800_000), run: async call => {
    if ([].concat(call.instructions ?? []).join('\n').includes(KEEP_ON_PR)) throw waiting(); // an agent sent back to stay on its pull request that still ends its turn: the engine's own wait
    w.calls.push(call);
    const out = await turns[Math.min(w.calls.length, turns.length) - 1](call, w);
    if (out instanceof Error) throw out;
    return { status: 'done', result: 'built it', met: [{ line: 1, evidence: 'read back' }], leftOut: [], proof: { sessionId: `s${w.calls.length}` }, ...out };
  } };
  const adapters = w.adapters = { github: hub, agent, tracker: { name: 'linear', comment: async (...a) => { w.comments.push(a); } } };
  const { code, waits } = w.steps = builtins(adapters);
  db.upsertTicket({ id: 'A-1', source: 'linear', job: 'build', intent: 'open', repo: 'r', title: 'Add a sum', body: 'Done when:\n- it adds', ...ticket });
  w.job = async (runbook, { run = 'r1' } = {}) => {
    if (!db.run(run)) db.startRun({ id: run, ticket: 'A-1', job: 'build', runbook });
    let r;
    for (let i = 0; i < 12; i++) { t += 60_000; r = await runJob(db, { run, runbook, ticket: db.ticket('A-1'), code, waits, adapters }); if (!r.redo) break; }
    return r;
  };
  w.later = ms => { t += ms; };
  w.now = () => t;
  return w;
}
const merges = (n = 7, more = {}) => (_, w) => { w.prs[n] = PR({ state: 'merged', ...w.prs[n], ...more, state: 'merged' }); w.differs = false; };
const waiting = () => Object.assign(new Error('agent waiting'), { kind: 'fatal', proof: { sessionId: 'sw' }, waiting: { on: [], reason: 'the checks still run', condition: 'merge' } });

test('the shipped runbook: one agent writes and merges, and the engine pushes, opens and merges nothing', async () => {
  const w = world({ turns: [merges()] }), r = await w.job(SHIPPED);
  assert.equal(r.state, 'done', JSON.stringify([r, w.db.waitingStep('r1')?.output]));
  assert.equal(w.calls.length, 1, 'no second agent: the work is on main');
  assert.match(w.calls[0].landing, new RegExp(LAND_MARK));
  assert.match(w.calls[0].landing, /Wait for its checks yourself/);
  assert.ok(w.calls[0].landing.includes(`HEAD:${branchFor('A-1')}`));
  assert.equal(w.calls[0].step.lands, true, 'it has the time to land');
  assert.deepEqual(w.engine, []);
  assert.equal(w.db.pr('r1'), 7);
  assert.equal(mergesOf(w.db, 'A-1').length, 1);
  assert.ok(w.comments.some(([, text]) => /pull\/7/.test(text)));
  assert.deepEqual(w.deleted, [branchFor('A-1')]);
});

test('red checks go back to the same session with the failed tests and the log, until the merge', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR({ checks: { failing: ['gate'], pending: [], cancelled: [] } }); }, merges()] });
  const r = await w.job(SHIPPED);
  assert.equal(r.state, 'done', JSON.stringify([r, w.db.waitingStep('r1')?.output]));
  assert.deepEqual(w.calls.map(c => c.step.id), ['make', 'land']);
  assert.equal(w.calls[1].follows ?? w.calls[1].resume, 's1', 'the session that wrote the change goes on');
});

for (const [name, pull, says] of [
  ['red', { checks: { failing: ['gate'], pending: [], cancelled: [] } }, /adds two.*expected 4, got 5/s],
  ['in conflict', { conflicting: true }, /conflicts with main/],
  ['green and not merged', {}, /it is not merged/],
  ['with running checks', { checks: { failing: [], pending: ['gate'], cancelled: [] } }, /checks still run: gate/],
]) test(`an old run that waits for its merge with its pull request ${name} reaches its agent at the next look, by itself`, async () => {
  const w = world({ turns: [merges(42)], prs: { 42: PR(pull) } }), { db } = w;
  db.startRun({ id: 'old', ticket: 'A-1', job: 'build', runbook: OLD });
  db.setPr('old', 42);
  db.addEntry({ ticket: 'A-1', kind: 'proof', key: 'proof:old:make:s0', body: { sessionId: 's0' } });
  for (const s of ['push', 'pr']) db.setStep('old', `build/${s}`, 'done', 'x');
  db.setStep('old', 'build/make', 'done', { status: 'done', result: 'built it' });
  db.setStep('old', 'build/arm', 'done', 'armed');
  // The wait as the engine before this one stored it: in line for the turn, with rounds of conflict spent.
  for (const n of [1, 2, 3]) db.addEntry({ ticket: 'A-1', kind: 'instruction', key: `redo:old:build/merged:${n}`, body: { text: 'conflict', conflict: true } });
  giveInstructions(db, 'A-1', 'old', 'build/make', [1, 2, 3].map(n => `redo:old:build/merged:${n}`));
  db.setStep('old', 'build/merged', 'waiting', { wake: ['pr.merged', 'check.finished'], said: { pr: 42, on: 'turn' }, until: { kind: 'event', events: ['pr.merged', 'check.finished'] } });
  db.moveRun('old', ['running'], 'waiting');
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, runbooks: { build: SHIPPED }, ...w.steps, adapters: w.adapters });
  for (let i = 0; i < 6 && db.run('old').state !== 'done'; i++) { w.later(11 * 60_000); await c.tick(); await c.settle(); }
  assert.equal(w.calls.length, 1);
  const told = w.calls[0].instructions.join('\n');
  assert.match(told, says);
  assert.match(told, new RegExp(LAND_MARK));
  assert.match(told, /[Pp]ull request 42/);
  assert.ok(told.includes(branchFor('A-1')), 'an agent on another machine has read nothing before');
  assert.equal(w.calls[0].resume, 's0', 'a local agent keeps its session');
  assert.equal(db.run('old').state, 'done');
  assert.deepEqual(w.engine, [], 'the engine itself changes nothing on GitHub: it turns on no auto-merge');
});

test('an old run whose steps to push and open are still ahead passes them with no push and no pull request', async () => {
  const w = world({ turns: [() => {}, merges()] }), r = await w.job(OLD);
  assert.equal(r.state, 'done', JSON.stringify([r, w.db.waitingStep('r1')?.output]));
  assert.deepEqual(w.engine, []);
  assert.equal(w.calls.length, 2, 'work with no pull request goes back to its agent');
  assert.match(w.calls[1].instructions.join('\n'), /no pull request is open for it/);
});

for (const [name, runbook] of [['shipped', SHIPPED], ['old', OLD]]) test(`work for his look is committed and held, and lands only after the look step (${name} runbook)`, async () => {
  const w = world({ ticket: { roles: ['owner-review'] }, turns: [() => {}, merges()] }), r = await w.job(runbook);
  assert.equal(r.state, 'done', JSON.stringify(r)); // the change names no picture, so there is nothing for him to judge
  const [first, second] = w.calls;
  assert.match(first.landing, new RegExp(HOLD_MARK));
  assert.equal(first.step.lands, undefined);
  assert.match(second.landing, new RegExp(LAND_MARK));
  assert.equal(w.calls.length, 2);
});

test('his yes on the look is asked before any pull request exists, once for the change', async () => {
  const w = world({ ticket: { roles: ['owner-review'] } }), { db } = w;
  db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  const look = (name = 'github.look') => w.steps.code[name]({ db, run: 'r1', ticket: db.ticket('A-1'), outputs: { make: { status: 'done', result: 'The page header shows a new colour.', attachments: ['look.png'] } } });
  let q;
  await assert.rejects(look('github.pr.arm'), e => { q = e.question; return e.blocked && /waits for the owner's yes/.test(e.message); });
  assert.equal(q.approval, 'merge:A-1:look1');
  assert.doesNotMatch(q.body, /null|undefined/);
  const round = ask(db, 'A-1', { need: { kind: 'ticket' }, ...q, files: undefined });
  await assert.rejects(look());
  answer(db, 'A-1', { round, choice: 'Merge it' });
  assert.equal(await look(), null);
  db.setPr('r1', 7);
  assert.equal(await look(), null, 'the number the pull request gets later asks nothing again');
});

test('a page ticket is held for its review, and other work looks at its own change first', async () => {
  const page = world({ ticket: { title: 'Redesign the settings page' } });
  await page.job(SHIPPED);
  const make = page.calls.find(c => c.step.id === 'make');
  assert.match(make.landing, new RegExp(HOLD_MARK));
  const plain = world({ turns: [merges()] });
  await plain.job(SHIPPED);
  assert.match(plain.calls[0].landing, /touches a page, a style or a drawn file, commit and end without a push/);
});

test('nothing that differs from main ends the run with no pull request', async () => {
  const w = world({ differs: false }), r = await w.job(SHIPPED);
  assert.equal(r.state, 'done', JSON.stringify([r, w.db.waitingStep('r1')?.output]));
  assert.equal(w.db.step('r1', 'build/landed').output, NO_CHANGE);
  assert.equal(w.calls.length, 1);
});

test('while the checks run no agent is started, and the agent is started again to merge once they ended', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR({ checks: { failing: [], pending: ['gate'], cancelled: [] } }); return waiting(); }, merges()] });
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 3; i++) { assert.equal(r.state, 'waiting'); w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(w.calls.length, 1, 'no agent only to wait');
  w.prs[7] = PR(); w.later(15 * 60_000); r = await w.job(SHIPPED);
  assert.equal(r.state, 'done', JSON.stringify([r, w.db.waitingStep('r1')?.output]));
  assert.equal(w.calls.length, 2);
});

test('a landing that fails the same way three times stops, and does not loop', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR({ checks: { failing: ['gate'], pending: [], cancelled: [] } }); }] });
  const r = await w.job(SHIPPED);
  assert.equal(r.state, 'failed');
  assert.match(r.error, /checks failed on pull request 7: gate/);
  assert.deepEqual(w.calls.map(c => c.step.id), ['make', 'land', 'land', 'land']);
});

test('a clean pull request its agent was sent back for once is merged by the engine, not sent back again', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR(); }] });
  const merged = [];
  w.hub.mergePr = async (n, head) => { merged.push([n, head]); w.prs[n] = PR({ state: 'merged' }); w.differs = false; };
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 3 && r.state === 'waiting'; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'done', JSON.stringify(r));
  assert.deepEqual(merged, [[7, 'h1']]);
  assert.deepEqual(w.calls.map(c => c.step.id), ['make', 'land', 'land']);
});

test('a clean pull request at a new head, after red rounds spent every send-back, is merged by the engine and the step does not fail', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR({ head: 'h14' }); }] });
  const merged = [];
  w.hub.mergePr = async (n, head) => { merged.push([n, head]); w.prs[n] = PR({ state: 'merged' }); w.differs = false; };
  w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  for (let n = 1; n <= 13; n++) w.db.addEntry({ ticket: 'A-1', kind: 'instruction', key: `redo:r1:build/landed:${n}`, body: { text: 'red', landing: 'red', head: `h${n}` } });
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 4 && r.state === 'waiting'; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'done', JSON.stringify(r));
  assert.deepEqual(merged, [[7, 'h14']]);
});

// GitHub's auto-merge (src/auto-merge.mjs): the engine turns it on while the checks run.
const RUNS = { failing: [], pending: ['gate'], cancelled: [] };
const opens = (more = {}) => (_, w) => { w.prs[7] = PR({ checks: RUNS, base: 'main', ...more }); return waiting(); };
const autoWorld = (more = {}) => {
  const w = world(more);
  w.armed = []; w.off = [];
  w.hub.armMerge = async (...a) => { w.armed.push(a); w.prs[7].armed = true; return true; };
  w.hub.disarmMerge = async n => { w.off.push(n); };
  return w;
};

test('a green pull request with auto-merge on gets a moment for GitHub, then its agent starts', async () => {
  const w = autoWorld({ turns: [opens(), merges()] });
  await w.job(SHIPPED);
  w.prs[7] = PR({ armed: true });
  w.later(3_600_000);
  assert.equal((await runJob(w.db, { run: 'r1', runbook: SHIPPED, ticket: w.db.ticket('A-1'), ...w.steps, adapters: w.adapters })).state, 'waiting');
  assert.equal(w.calls.length, 1);
  w.later(3_600_000);
  assert.equal((await w.job(SHIPPED)).state, 'done');
  assert.equal(w.calls.length, 2);
});

test('a ticket is not done while the pull request of an earlier run is open', async () => {
  const w = world({ prs: { 5: PR({ branch: 'of/older' }) }, turns: [merges(), (_, x) => { x.prs[5].state = 'closed'; }] });
  w.db.startRun({ id: 'r0', ticket: 'A-1', job: 'build', runbook: SHIPPED }); w.db.setPr('r0', 5); w.db.moveRun('r0', ['running'], 'failed');
  const r = await w.job(SHIPPED);
  assert.equal(r.state, 'done', JSON.stringify([r, w.db.waitingStep('r1')?.output]));
  assert.equal(w.calls.length, 2);
  assert.match(w.calls[1].instructions.concat(w.calls[1].landing).join('\n'), new RegExp(LAND_MARK));
  assert.equal(mergesOf(w.db, 'A-1').length, 1, 'the merge is recorded once');
});

test('commits made after the merge need a pull request of their own', async () => {
  const w = world({ prs: { 7: PR({ state: 'merged' }) } });
  w.tip = 'h2';
  w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: OLD }); w.db.setPr('r1', 7);
  await assert.rejects(w.steps.waits['github.pr.merged']({ db: w.db, run: 'r1', ticket: w.db.ticket('A-1'), outputs: {}, step: {} }), e => e.landing === 'none' && /Pull request 7 is merged, and the branch .* holds later work/.test(e.sendBack));
});

test('a used-up Actions budget waits with no agent', async () => {
  const w = world({ prs: { 7: PR({ checks: { failing: ['gate'], pending: [], cancelled: [] } }) } });
  w.hub.checks = async () => { throw Object.assign(new Error('the Actions budget is spent'), { budget: true, kind: 'billing' }); };
  w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: OLD }); w.db.setPr('r1', 7);
  const ctx = { db: w.db, run: 'r1', ticket: w.db.ticket('A-1'), outputs: {}, step: {} };
  assert.equal(await w.steps.waits['github.pr.merged'](ctx), false);
  assert.equal(ctx.said.on, 'budget');
});

test('a pause or a stop takes the run of a landing agent away, so nothing of it merges', async () => {
  let started, end;
  const begun = new Promise(ok => { started = ok; });
  const w = world({ turns: [() => new Promise(ok => { started(); end = ok; }), () => new Error('stopped')] });
  const c = createController(w.db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: SHIPPED }, ...w.steps, adapters: w.adapters });
  await c.tick(); await begun;
  assert.equal(w.db.runsOf('A-1')[0].state, 'running');
  c.configure({ paused: true });
  await c.tick();
  assert.equal(w.db.runsOf('A-1')[0].state, 'cancelling', 'the job process of a cancelling run is ended, and its agent with it');
  end(new Error('stopped'));
  await c.settle();
  assert.deepEqual(w.engine, []);
});

test('an open pull request never opens a done ticket again; one of an earlier run is closed', async () => {
  const w = world({ prs: { 5: PR({ branch: 'of/older' }), 7: PR() } }), { db } = w;
  for (const [id, n] of [['r1', 5], ['r2', 7]]) { db.startRun({ id, ticket: 'A-1', job: 'build', runbook: SHIPPED }); db.setPr(id, n); db.moveRun(id, ['running'], 'done'); }
  w.hub.openPrs = async () => [{ number: 5, head: branchFor('A-1') }, { number: 7, head: branchFor('A-1') }];
  await settleStrays(db, [w.hub]);
  assert.deepEqual(w.closed.map(x => x[0]), [5]);
  assert.match(w.closed[0][1], /A-1.*The branch stays/);
  assert.equal(db.ticket('A-1').stage, 'done');
  assert.equal(db.pendingEvents().filter(e => e.type === 'restart').length, 0);
});

test('a session that goes on is told to go on, not that its answer was refused', () => {
  assert.doesNotMatch(sendBackPrompt([LAND({ branch: 'b' })]), /Do not redo any work/);
  assert.match(sendBackPrompt(['leftOut is missing']), /Do not redo any work/);
});

test('a stored conflict instruction of the older engine never keeps a run on this machine', () => {
  const { db } = world();
  db.addEntry({ ticket: 'A-1', kind: 'instruction', key: 'diagnosed:r:build/merged:update-conflict', body: { text: 'The step broke. Fetch origin, rebase this branch on origin/main and resolve the conflicts.', rewrites: true } });
  assert.equal(rewriteDue(db, 'A-1'), false);
  db.addEntry({ ticket: 'A-1', kind: 'instruction', key: 'cleared:1', body: { text: 'Squash the commit that holds the word.', rewrites: true } });
  assert.equal(rewriteDue(db, 'A-1'), true, 'a real rewrite stays');
});

test('a read of the landing that faults before a step holds that step until the time the fault names', async () => {
  let reads = 0, down = true;
  const w = world({ turns: [(_, x) => { const ok = x.hub.findPr; x.hub.findPr = async b => { if (!down) return ok(b); reads++; throw Object.assign(new Error('gh: API rate limit exceeded (HTTP 403)'), { kind: 'transient', rateLimited: true, retryAt: x.now() + 3_600_000 }); }; merges()(_, x); }] }), { db } = w;
  db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  const go = () => executeRun(db, 'r1', { runbooks: { build: SHIPPED }, ...w.steps, adapters: w.adapters, rules: {} });
  const r = await go(), held = db.waitingStep('r1');
  assert.equal(r.state, 'waiting');
  assert.equal(held?.id, 'build/check');
  assert.ok(held.output.retryAt >= w.now() + 3_600_000, 'not due before the reset');
  assert.equal(held.output.until.kind, 'time');
  assert.equal(reads, 1);
  down = false; w.later(4_000_000); db.moveRun('r1', ['waiting'], 'running');
  assert.equal((await go()).state, 'done');
  assert.equal(w.calls.length, 1);
});

test('a read before a step that fails for good fails that step, and a step that waits on an answer keeps its question', async () => {
  const w = world({ turns: [(_, x) => { x.hub.findPr = async () => { throw Object.assign(new Error('no such repository'), { kind: 'fatal' }); }; }] });
  const r = await w.job(SHIPPED);
  assert.deepEqual([r.state, r.step], ['failed', 'build/check']);
  const v = world({ prs: { 7: PR() } }), { db } = v;
  db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  for (const s of SHIPPED.steps.slice(0, 6)) db.setStep('r1', `build/${s.id}`, 'done', 'x');
  db.setStep('r1', 'build/land', 'waiting', { asked: 1, question: 'q', until: { kind: 'question', ticket: 'A-1', round: 1 } });
  v.hub.findPr = async () => { throw Object.assign(new Error('HTTP 502'), { kind: 'transient' }); };
  assert.ok((await v.job(SHIPPED)).retryAt);
  assert.equal(db.step('r1', 'build/land').output.asked, 1);
});

test('a ticket whose last pull request merged is done at once: no result, no test, no release holds it open', async () => {
  const w = world({ turns: [waiting, merges()] });
  w.db.addEntry({ ticket: 'A-1', kind: 'made', key: 'diagnose:zz', body: { id: 'A-1' } });
  w.hub.mergeCommit = async () => 'abc';
  w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  w.prs[7] = PR({ state: 'merged' }); w.differs = false; w.db.setPr('r1', 7);
  for (const id of ['make', 'check', 'pagereview', 'pagecheck', 'look']) w.db.setStep('r1', `build/${id}`, 'done', id === 'make' ? { status: 'done', result: 'the checks still run', landing: true } : true);
  const r = await w.job(SHIPPED);
  assert.equal(r.state, 'done', JSON.stringify([r, w.db.waitingStep('r1')?.output]));
  w.db.moveRun('r1', ['running'], 'done');
  assert.equal(w.db.ticket('A-1').stage, 'done', 'a ticket whose last pull request merged never stays open');
  assert.equal(w.calls.length, 0, 'no agent is started for the missing result');
  assert.match(w.comments.at(-1)[1], /^Done: the pull request merged: .*pull\/7/);
});

test('an order the owner gave after the merge files one new ticket, and the merged one is done', async () => {
  const w = world({ turns: [merges()] });
  const made = [];
  w.adapters.tracker.create = async ({ title, body, job, repo }) => { made.push({ body }); return { id: `A-${made.length + 1}`, source: 'linear', title, body, job, repo }; };
  w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  w.db.addEntry({ ticket: 'A-1', kind: 'question', round: 1, key: 'q:A-1:1', body: { text: 'Which colour?' } });
  answer(w.db, 'A-1', { round: 1, text: 'Make it blue' });
  w.db.setStep('r1', 'build/make', 'done', { status: 'done', result: 'built it' });
  w.prs[7] = PR({ state: 'merged' }); w.differs = false; w.db.setPr('r1', 7);
  for (const id of ['check', 'pagereview', 'pagecheck', 'look']) w.db.setStep('r1', `build/${id}`, 'done', true);
  const r = await w.job(SHIPPED);
  assert.equal(r.state, 'done', JSON.stringify(r));
  assert.equal(made.length, 1);
  assert.match(made[0].body, /Make it blue/);
  assert.equal(w.calls.length, 0, 'the build does not run again');
  w.db.setStep('r1', 'build/landed', 'redo');
  await w.job(SHIPPED);
  assert.equal(made.length, 1, 'a restart files nothing twice');
});

test('a done ticket never opens again: its open pull request starts no agent', async () => {
  const w = world({ prs: { 7: PR({ checks: { failing: ['gate'], pending: [], cancelled: [] } }) } });
  w.db.upsertTicket({ id: 'A-1', source: 'linear', intent: 'closed' });
  w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  w.db.setPr('r1', 7);
  for (const id of ['make', 'check', 'pagereview', 'pagecheck', 'look']) w.db.setStep('r1', `build/${id}`, 'done', id === 'make' ? { status: 'done', result: 'built it' } : true);
  const r = await w.job(SHIPPED);
  assert.equal(r.state, 'done', JSON.stringify(r));
  assert.equal(w.calls.length, 0);
  assert.equal(w.db.ticket('A-1').intent, 'closed');
  assert.equal(w.db.reopenDone('A-1'), false, 'only an outcome is taken back');
  assert.equal(w.db.ticket('A-1').stage, 'done');
});

test('the check of the merge may not wait for time', async () => {
  const w = world({ turns: [merges()] });
  w.steps.waits['github.pr.merged'] = Object.assign(async ctx => { ctx.until = { kind: 'time', at: w.now() + 1000 }; return false; }, {});
  const r = await w.job(SHIPPED);
  assert.equal(r.state, 'failed');
  assert.match(r.error, /may not wait for time/);
});

test('when the build ended while its checks ran, the landing step gives the result of the build', async () => {
  const land = SHIPPED.steps.find(s => s.id === 'land');
  assert.equal(onlyLands(land, { make: { status: 'done', leftOut: [] } }), true);
  assert.equal(onlyLands(land, { make: { status: 'done', landing: true } }), false);
  // A picture of the build on the branch is refused at the end of a build: so it is at the end of this step too.
  const w = world({ turns: [waiting, merges()] });
  w.hub.addedFiles = async () => ['screenshots/a.png'];
  const r = await w.job(SHIPPED);
  assert.equal(r.state, 'failed');
  assert.match(r.error, /picture files/);
});

test('a build that changed nothing still waits for his look while an earlier pull request is open', async () => {
  const turn = () => ({ noChange: true, attachments: ['a.png'] });
  const w = world({ differs: false, ticket: { roles: ['owner-review'] }, prs: { 7: PR() }, turns: [turn] });
  const r = await w.job(SHIPPED);
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  assert.equal(w.db.openQuestion('A-1')?.body.text, 'This change is for your look. Merge it?');
  assert.equal(w.prs[7].state, 'open');
  const none = world({ differs: false, ticket: { roles: ['owner-review'] }, turns: [turn] });
  assert.equal((await none.job(SHIPPED)).state, 'done');
  assert.equal(none.db.openQuestion('A-1'), null);
});

test('a repository with its own base branch and remote gets both in the landing text, and no other repository does', () => {
  const text = LAND({ branch: 'of/a' });
  assert.match(landTo(text, { base: 'develop', remote: 'upstream' }), /branch develop of the remote upstream[\s\S]*--base develop/);
  assert.equal(landTo(text, { base: 'main', remote: 'origin' }), text);
  assert.equal(landTo('Review this.', { base: 'develop' }), 'Review this.');
});

test('a branch whose tip is the head of a merged pull request an earlier run landed is not unlanded work, though a merge of it still looks like a change', async () => {
  const w = world({ prs: { 7: PR({ state: 'merged', head: 'h1' }) } });
  w.db.startRun({ id: 'r0', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  w.db.addEvent({ key: 'engine:merged:r0:7', source: 'engine', type: 'pr.merged', ticket: 'A-1', payload: { number: 7 } }, { handled: true });
  w.tip = 'h1'; w.differs = true;
  w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  const s = await landingState({ db: w.db, run: 'r1', ticket: w.db.ticket('A-1'), outputs: {}, step: {}, adapters: w.adapters });
  assert.equal(s.on, 'nothing');
  w.tip = 'h2';
  assert.equal((await landingState({ db: w.db, run: 'r1', ticket: w.db.ticket('A-1'), outputs: {}, step: {}, adapters: w.adapters })).on, 'none', 'later work still needs a pull request');
});

test('a run whose own pull request is merged is not sent back when its branch tip is the head of another merged pull request the engine counted', async () => {
  const w = world({ prs: { 7: PR({ state: 'merged', head: 'h1' }), 8: PR({ state: 'merged', head: 'h0' }) } });
  w.db.startRun({ id: 'r0', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  w.db.addEvent({ key: 'engine:merged:r0:7', source: 'engine', type: 'pr.merged', ticket: 'A-1', payload: { number: 7 } }, { handled: true });
  w.tip = 'h1'; w.differs = true;
  w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  w.db.setPr('r1', 8);
  const s = await landingState({ db: w.db, run: 'r1', ticket: w.db.ticket('A-1'), outputs: {}, step: {}, adapters: w.adapters });
  assert.notEqual(s.on, 'none');
  w.tip = 'h2';
  assert.equal((await landingState({ db: w.db, run: 'r1', ticket: w.db.ticket('A-1'), outputs: {}, step: {}, adapters: w.adapters })).on, 'none');
});

test('a pull request closed without merging sends the agent back to open a new one, and the new one lands', async () => {
  const w = world({ prs: { 26: PR({ state: 'closed', head: 'h1' }) }, turns: [
    (_, x) => { x.prs[26].state = 'closed'; },
    (call, x) => { assert.match(call.sendBack ?? call.landing ?? '', /gh pr create/); x.prs[27] = PR({ state: 'merged', head: 'h1' }); x.differs = false; },
  ] });
  w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  w.db.setPr('r1', 26);
  const s = await landingState({ db: w.db, run: 'r1', ticket: w.db.ticket('A-1'), outputs: {}, step: {}, adapters: w.adapters });
  assert.equal(s.on, 'closed');
  const { landingFault } = await import('../src/landing.mjs');
  const e = landingFault(s, { text: 'T' });
  assert.match(e.sendBack, /gh pr create/, 'it says how to get the work to main again');
  assert.match(e.sendBack, /never reopen|do not reopen/i);
  assert.equal(e.faultCause, 'landing-unfinished');
});

test('a clean pull request whose mergeability GitHub has not settled is waited for, not sent back again and again', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR({ unknown: true }); }] });
  const merged = [];
  w.hub.mergePr = async (n, head) => { merged.push([n, head]); w.prs[n] = PR({ state: 'merged' }); w.differs = false; };
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 6; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  assert.deepEqual(w.calls.map(c => c.step.id), ['make', 'land', 'land'], 'the agent is sent back as before, then the engine waits');
  w.prs[7] = PR();
  for (let i = 0; i < 3 && r.state === 'waiting'; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'done', JSON.stringify(r));
  assert.deepEqual(merged, [[7, 'h1']]);
});

test('a clean pull request held by checks that also fail on main is waited for after one send-back, not sent back again and again', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR({ checks: { failing: [], pending: [], cancelled: [], onMain: ['gate'] } }); }] });
  w.hub.mergePr = async () => { throw new Error('must not merge'); };
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 6; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  assert.deepEqual(w.calls.map(c => c.step.id), ['make', 'land', 'land'], 'the agent is sent back as before, then the engine waits');
});

test('a clean pull request the engine could not merge sends its agent back with the reason GitHub gave', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR(); }] });
  w.hub.mergePr = async () => { throw new Error('Pull request is not mergeable: a review thread is unresolved'); };
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 3 && r.state === 'waiting'; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  const last = w.calls.at(-1), told = [].concat(last.instructions, last.landing ?? []).join('\n');
  assert.match(told, /GitHub refused: Pull request is not mergeable: a review thread is unresolved/);
});

test('a merge GitHub refuses once for a clean pull request is tried again by the engine, and the agent is not sent back a third time', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR(); }] });
  let tries = 0;
  w.hub.mergePr = async n => { if (++tries === 1) throw new Error('Base branch was modified. Review and try the merge again.'); w.prs[n] = PR({ state: 'merged' }); w.differs = false; };
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 4 && r.state === 'waiting'; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'done', JSON.stringify(r));
  assert.equal(tries, 2);
  assert.deepEqual(w.calls.map(c => c.step.id), ['make', 'land', 'land']);
});

test('a merge GitHub refuses the same way at the same commit waits for GitHub, and does not send the agent back again and again', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR(); }] });
  w.hub.mergePr = async () => { throw new Error('Pull request is not mergeable: a review is required'); };
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 6 && r.state === 'waiting'; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  assert.ok(w.calls.filter(c => c.step.id === 'land').length === 3, 'the agent is told with the reason once, then the run waits, not on every look');
});

for (const [name, extra] of [['behind main', { behind: true }], ['a draft', { refused: 'draft' }]]) {
  test(`a clean pull request that is ${name} is waited for after one send-back, not sent back again and again`, async () => {
    const w = world({ turns: [(_, x) => { x.prs[7] = PR(extra); }] });
    w.hub.mergePr = async () => { throw new Error('must not merge'); };
    let r = await w.job(SHIPPED);
    for (let i = 0; i < 6; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
    assert.equal(r.state, 'waiting', JSON.stringify(r));
    assert.deepEqual(w.calls.map(c => c.step.id), ['make', 'land', 'land'], 'the agent is sent back as before, then the engine waits');
  });
}

test('a merge GitHub refuses with new words each time at the same commit does not send the agent back again and again', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR(); }] });
  let n = 0;
  w.hub.mergePr = async () => { throw new Error(`Pull request is not mergeable: try ${++n}`); };
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 8 && r.state === 'waiting'; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  assert.equal(w.calls.filter(c => c.step.id === 'land').length, 3, 'the agent is told once with the reason, then the run waits');
});

test('a clean pull request still a draft at the commit its agent was told about waits for GitHub, and is not sent back again and again', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR({ refused: 'draft' }); }] });
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 6 && r.state === 'waiting'; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  assert.equal(w.calls.filter(c => c.step.id === 'land').length, 2, 'told once at this commit, then the run waits');
});

test('a gate that found no passed test run for the head sends the agent back to push a new commit, never to edit the body or rerun', async () => {
  const w = world({ prs: { 7: PR({ checks: { failing: ['gate'], pending: [], ran: ['52192094422'] } }) } });
  w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  w.db.setPr('r1', 7);
  const s = await landingState({ db: w.db, run: 'r1', ticket: w.db.ticket('A-1'), outputs: {}, step: {}, adapters: w.adapters });
  assert.equal(s.on, 'red');
  const { landingFault } = await import('../src/landing.mjs');
  const e = landingFault(s, { text: 'T', failure: { log: 'EDITED: true\nno passed run tested this head\nProcess completed with exit code 1.' } });
  assert.match(e.sendBack, /Push a new commit/);
  assert.match(e.sendBack, /Do not edit the pull request body or rerun the gate/);
  assert.equal(landingFault(s, { text: 'T', failure: { log: 'other' } }).sendBack.includes('Push a new commit'), false);
});

test('a clean pull request with checks that fail on main too, told once at its commit, waits for GitHub and is not sent back again and again', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR({ checks: { failing: [], pending: [], cancelled: [], onMain: ['unit'] } }); }] });
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 6 && r.state === 'waiting'; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  assert.equal(w.calls.filter(c => c.step.id === 'land').length, 2, 'told once at this commit, then the run waits');
});

test('a clean pull request the engine cannot merge itself, once its rounds are spent, waits for GitHub and is not sent back again and again', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR(); }] });
  delete w.hub.mergePr;
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 6 && r.state === 'waiting'; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  assert.equal(w.calls.filter(c => c.step.id === 'land').length, 3, 'the build and the rounds that count, then the run waits');
});

// A check of the newest head that is not listed yet is no ended check: no build is told to merge on it.
for (const [name, checks, wait] of [
  ['none listed yet (a push seconds ago)', { failing: [], pending: [], cancelled: [], none: true }, false],
  ['a required check that has not started', { failing: [], pending: [], cancelled: [], missing: ['gate'] }, false],
  ['a check queued or running', { failing: [], pending: ['gate'], cancelled: [] }, false],
]) test(`landingState reads a head with ${name} as checking`, async () => {
  const w = world({ prs: { 7: PR({ checks }) } });
  w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  w.db.setPr('r1', 7);
  if (wait) holdLanding(w.db, 'r1');
  const s = await landingState({ db: w.db, run: 'r1', ticket: w.db.ticket('A-1'), outputs: {}, step: {}, adapters: w.adapters });
  assert.equal(s.on, 'checks');
});

test('landingState reads an unlisted check as checking while the wait is within its window or for an older head, green after it', async () => {
  const read = async (checks, wait, head = 'h1') => {
    const w = world({ prs: { 7: PR({ head, checks }) } });
    w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
    w.db.setPr('r1', 7);
    holdLanding(w.db, 'r1', wait);
    return (await landingState({ db: w.db, run: 'r1', ticket: w.db.ticket('A-1'), outputs: {}, step: {}, adapters: w.adapters })).on;
  };
  const missing = { failing: [], pending: [], cancelled: [], missing: ['gate'] }, none = { failing: [], pending: [], cancelled: [], none: true };
  assert.equal(await read(missing, {}), 'checks', 'the wait just began: the window is not spent');
  assert.equal(await read(none, {}), 'checks');
  assert.equal(await read(missing, { head: 'h0' }), 'checks', 'the wait was for an older head');
  assert.equal(await read(missing, { head: 'h1', began: Date.now() - QUIET_MS - 1 }), 'green', 'the window of this head is spent');
  assert.equal(await read({ failing: [], pending: ['gate'], cancelled: [] }, { head: 'h1', began: 0 }), 'checks', 'a queued or running check after the wait began is checking');
});

test('a clean pull request whose head GitHub did not give is waited for after one send-back, not sent back again and again', async () => {
  const w = world({ turns: [(_, x) => { x.prs[7] = PR({ head: null }); }] });
  w.hub.mergePr = async () => { throw new Error('must not merge'); };
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 8 && r.state === 'waiting'; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  assert.deepEqual(w.calls.map(c => c.step.id), ['make', 'land', 'land'], 'the agent is sent back as before, then the engine waits');
});

test('a clean pull request that is behind main again at each new head is waited for after one send-back, not sent back for every head', async () => {
  let n = 0;
  const w = world({ turns: [(_, x) => { x.prs[7] = PR({ behind: true, head: `h${++n}` }); }] });
  w.hub.mergePr = async () => { throw new Error('must not merge'); };
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 8; i++) { w.later(15 * 60_000); w.prs[7] = PR({ behind: true, head: `h${100 + i}` }); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  assert.deepEqual(w.calls.map(c => c.step.id), ['make', 'land', 'land'], 'told once that the branch is behind, then the run waits whatever the head');
});

test('the landing text keeps the agent on its pull request until it is merged, and never tells it to end its turn while checks run', () => {
  const text = LAND({ branch: 'of/a' });
  assert.doesNotMatch(text, /Do not wait for the checks|do not read them|end your turn at once/);
  assert.match(text, /Wait for its checks/);
  assert.match(text, /first failed (job|check)/);
  assert.match(text, /gh pr checks[^\n]*--watch/);
  assert.match(text, /merge it yourself/);
  assert.match(text, /not counted against the time limit of the step|queue/);
  assert.match(text, /fails on main too/);
});

test('the engine turns on no auto-merge while the checks of a pull request run: its agent merges it', async () => {
  const w = autoWorld({ turns: [opens()] });
  await w.job(SHIPPED);
  w.later(3_600_000);
  await w.job(SHIPPED);
  assert.deepEqual(w.armed, []);
});

test('a pull request closed without merging, whose replacement the agent could not open, makes the engine wait after one send-back, not fault', async () => {
  const w = world({ prs: { 26: PR({ state: 'closed', head: 'h1' }) }, turns: [(_, x) => { x.prs[26].state = 'closed'; }] });
  let r = await w.job(SHIPPED);
  for (let i = 0; i < 4 && r.state !== 'waiting'; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'waiting', JSON.stringify(r));
  assert.deepEqual(w.calls.map(c => c.step.id), ['make', 'land', 'land'], 'one send-back, then the engine waits');
  w.prs[27] = PR({ state: 'merged', head: 'h1' }); w.differs = false;
  for (let i = 0; i < 3 && r.state === 'waiting'; i++) { w.later(15 * 60_000); r = await w.job(SHIPPED); }
  assert.equal(r.state, 'done', JSON.stringify(r));
});

test('a pull request the ticket asked to close unmerged is not sent back when the run says it changed nothing', async () => {
  const w = world({ prs: { 13: PR({ state: 'closed', head: 'h1' }) } });
  w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
  w.db.setPr('r1', 13);
  const base = { db: w.db, run: 'r1', ticket: w.db.ticket('A-1'), outputs: {}, step: {}, adapters: w.adapters };
  assert.equal((await landingState(base)).on, 'closed', 'with no such word the closed pull request is still sent back');
  const s = await landingState({ ...base, claims: true });
  assert.equal(s.on, 'nothing');
  const { landingFault } = await import('../src/landing.mjs');
  assert.match(landingFault({ on: 'closed', pr: 13, branch: 'b', p: {} }, { text: 'T' }).sendBack, /"noChange": true/);
});

test('later commits whose own pull request was closed unmerged are not sent back after a merged one, when the run says it changed nothing', async () => {
  const at = async (prs, claims) => {
    const w = world({ prs: { 3: PR({ state: 'merged', head: 'h3' }) } });
    w.db.startRun({ id: 'r1', ticket: 'A-1', job: 'build', runbook: SHIPPED });
    w.db.setPr('r1', 3);
    const old = w.adapters.githubFor, hub = h => ({ ...h, findPr: async () => null, localHead: async () => 'h9', holds: async () => false, changed: async () => true, branchFacts: async () => ({ tip: 'h9', prs }) });
    const adapters = old ? { ...w.adapters, githubFor: (...a) => hub(old(...a)) } : { ...w.adapters, github: hub(w.adapters.github) };
    return (await landingState({ db: w.db, run: 'r1', ticket: w.db.ticket('A-1'), outputs: {}, step: {}, adapters, claims })).on;
  };
  const merged = { number: 3, state: 'MERGED', head: 'h3' }, closed = { number: 13, state: 'CLOSED', head: 'h8' };
  assert.equal(await at([closed, merged], true), 'merged');
  assert.equal(await at([closed, merged], false), 'none', 'with no such word the later commits are still sent back');
  assert.equal(await at([merged], true), 'none', 'with no closed pull request they are work main lacks');
  assert.equal(await at([{ ...closed, number: 2 }, merged], true), 'none', 'one closed before the merge says nothing about them');
});
