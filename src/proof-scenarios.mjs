// The proof system end to end (`outcome-factory proof scenarios`): each case starts a scratch engine on a scratch store (an in-memory
// database, the local tracker, no live data) with a stub agent, and drives it through the real controller: the proof scheduler, the
// lock, the proof check run (read, count, why, explain) and the edit route. One line for each case, then `yes` when every case passes,
// else `no`. Nothing here reads or writes the engine's own store, the tracker or the network (the edit route listens on 127.0.0.1).
import { open } from './db.mjs';
import { createController } from './controller.mjs';
import { createApi } from './api.mjs';
import { builtins } from './steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from './proof-read.mjs';
import { answer } from './questions.mjs';
import { LOOSEN } from './proof-why.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { sleep, MINUTE, HOUR, DAY } from './time.mjs';

const T0 = Date.UTC(2026, 11, 20, 15);
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] }; // the outcome's own review waits beside the check
const SRC = { type: 'judged-text', text: 'the scratch reads', question: 'How many reads are there?', evidence: [{ type: 'command', command: 'od -An -N8 -tx1 /dev/urandom', read: 'a new value on every read', select: 'number' }] };
const PAGE = { type: 'web-page', url: 'https://scratch.example/reads', read: 'the reads', select: 'field:n' }; // a typed source: code reads it, so a number target is allowed
const HOURLY = { type: 'clock', every: 1, unit: 'hours' };
const typed = ({ number = 3, trigger = HOURLY, source = SRC, window = null } = {}) => ({ target: { comparison: '>=', number, unit: 'count' }, window, trigger, source, readOn: source.type === 'judged-text' ? 'engine Mac' : 'anywhere' });

class Miss extends Error {}
const expect = (ok, what) => { if (!ok) throw new Miss(what); };

// A scratch engine: open outcomes `ids`, each with `lines` (Done-when texts, keyed) and their typed `proofs` (by line), each line served
// by a finished build ticket and judged at wait by its review. The stub agent answers the read step with `read(a, n)` (fields for each due proof, by line) and the why
// step with `why(a, n)`; `hold` keeps each answer until it is released. `slots` 0 is a paused work stream.
export function scratch({ ids = ['G'], lines = ['Posts have 3 reads [reads]'], proofs = { 1: typed() }, slots = 2, sideJobs = undefined, read = () => ({ value: 0 }), why = () => [], hold = false, clock = { now: T0 }, file = ':memory:', seed = true, proofRead } = {}) {
  const db = open(file, { now: () => clock.now });
  for (const id of seed ? ids : []) {
    db.upsertTicket({ id, source: 's', job: 'review', intent: 'open', title: `Goal ${id}`, body: `## Done when\n${lines.map(t => `- ${t}`).join('\n')}` });
    lines.forEach((_, i) => db.upsertTicket({ id: `${id}-s${i + 1}`, source: 's', parent: id, outcome: id, job: 'build', intent: 'closed', repo: 'r', line: i + 1, title: `Build line ${i + 1}` }));
    // Old judged-text proofs with a number target are stored as they were before the writers refused new ones: an unchanged old proof still runs.
    for (const [line, proof] of Object.entries(proofs)) db.setTypedProof(id, Number(line), proof, 'owner');
    // The outcome's review has judged each line at wait: the engine watches its proofs (src/db.mjs watched).
    db.judgeLines(id, 'r0', lines.map((_, i) => ({ line: i + 1, state: 'wait', next: null, value: '0', method: 'scratch' })));
  }
  const calls = [], waiting = [], said = [];
  const adapters = { tracker: local({ db }), ...(proofRead && { proofRead }) };
  adapters.agent = {
    run: async a => {
      calls.push(a);
      const n = calls.length, made = new Date(clock.now).toISOString(), proof = { sessionId: `s${n}`, turns: 2 };
      if (hold) await new Promise(ok => waiting.push(ok));
      // Each answer is a RESULT line read by the agent adapter's own reader: a field its schema lacks is dropped, as it is live.
      const said = a.step.id === 'why' ? { status: 'done', result: 'why', why: why(a, n) }
        : { status: 'done', result: 'read', checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, made, ...read(a, n, p.line) })) };
      return { ...parseResult(`RESULT: ${JSON.stringify(said)}`), proof };
    },
  };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots }], slots: Math.max(slots, 1), sideJobs, runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK), review: REVIEW }, code, waits: { ...waits, never: async () => false }, adapters, log: t => said.push(t) });
  const pass = async (n = 3) => { for (let i = 0; i < n; i++) { await c.tick(); if (!hold) await c.settle(); } };
  const later = async ms => { clock.now += ms; await pass(); };
  const release = async () => { while (!waiting.length) await sleep(1); waiting.splice(0).forEach(ok => ok()); await c.settle(); };
  const reads = () => calls.filter(a => a.step.id === 'read');
  const whys = () => calls.filter(a => a.step.id === 'why');
  const filedWork = (id = 'G') => db.children(id).filter(t => t.job === 'build' && !/-s\d+$/.test(t.id));
  const line = (n = 1, id = 'G') => db.lines(id).find(l => l.line === n);
  return { db, clock, c, calls, said, adapters, pass, later, release, reads, whys, filedWork, line };
}

const down = () => ({ unread: true, reason: 'the scratch source answered 503' });
const build = (db, id, line = 1) => db.upsertTicket({ id, source: 's', parent: 'G', job: 'build', intent: 'open', title: `Build ${id}`, line });
const close = (db, id) => db.upsertTicket({ id, source: 's', intent: 'closed' });

// Each event trigger, with how the engine stores it when it arrives.
const ARRIVE = {
  'ticket-done': db => db.addEvent({ key: 'e', source: 's', type: 'ticket.upsert', ticket: 'G-s1', payload: { intent: 'closed' } }),
  'pr-merged': db => db.addEvent({ key: 'e', source: 'github', type: 'pr.merged', ticket: 'G-s1' }),
  'ci-finished': db => db.addEvent({ key: 'e', source: 'github', type: 'check.finished', ticket: 'G' }),
  'release-published': db => db.addEvent({ key: 'e', source: 'github', type: 'release.published', ticket: null, payload: { repo: 'scratch/r', tag: 'v1.0.0' } }),
  'run-ended': db => { db.setIntent('G-s1', 'open'); db.startRun({ id: 'G-s1#1', ticket: 'G-s1', job: 'build' }); db.moveRun('G-s1#1', ['running'], 'done'); db.setIntent('G-s1', 'closed'); },
  'report-landed': db => db.addEvent({ key: 'e', source: 'engine', type: 'report.landed', ticket: 'G' }),
};
const eventCase = event => ({
  name: `event trigger "${event}" wakes its proof`,
  async run(make) {
    const w = make({ proofs: { 1: typed({ trigger: { type: 'event', event } }) }, read: () => ({ value: 1 }) });
    await w.later(HOUR);
    expect(w.reads().length === 0, 'the proof was read before its event came');
    ARRIVE[event](w.db);
    await w.later(MINUTE);
    expect(w.reads().length === 1, `the event did not start a proof check (${w.reads().length} reads)`);
    return w;
  },
});

export const CASES = [
  { name: 'a proof is locked while a build ticket under its line is open, and unlocks when it is done',
    async run(make) {
      const w = make({ read: () => ({ value: 1 }) });
      build(w.db, 'B1');
      await w.pass();
      await w.later(2 * HOUR);
      expect(w.line().mark?.lock === 1, `the line is not locked by its open build ticket (lock ${w.line().mark?.lock})`);
      expect(w.reads().length === 0, 'a locked proof was read');
      close(w.db, 'B1');
      await w.pass();
      expect(w.line().mark?.lock === undefined, 'the proof stayed locked after its build ticket was done');
      expect(w.reads().length === 1, 'the unlocked proof was not read at once after its last ticket');
      await w.later(HOUR);
      expect(w.reads().length === 2, 'the unlocked proof was not read on its clock');
      return w;
    } },
  { name: 'a clock trigger is due at its time, not before',
    async run(make) {
      const w = make({ read: () => ({ value: 1 }) });
      await w.pass();
      await w.later(HOUR - MINUTE);
      expect(w.reads().length === 0, 'the proof was read before its clock');
      await w.later(MINUTE);
      expect(w.reads().length === 1, 'the proof was not read at its clock');
      expect(w.db.checkIns('G', 1)[0]?.value === 1, 'the check-in was not counted');
      return w;
    } },
  ...Object.keys(ARRIVE).map(eventCase),
  { name: 'a paused work stream starts nothing and writes "skipped: stream paused"',
    async run(make) {
      const w = make({ slots: 0, read: () => ({ value: 1 }) });
      await w.pass();
      await w.later(HOUR);
      expect(w.calls.length === 0, 'a session started in a paused work stream');
      expect(w.db.checkIns('G', 1).map(x => x.skipped).join() === 'stream paused', 'no "skipped: stream paused" check-in');
      return w;
    } },
  { name: 'past the limit of side jobs a check is queued, and it starts when one ends',
    async run(make) {
      const w = make({ ids: ['G', 'H'], sideJobs: 2, hold: true, read: () => ({ value: 5 }) });
      const checks = id => w.db.runsOf(id).filter(r => r.job === PROOF_JOB).length;
      await w.pass();
      w.clock.now += HOUR;
      await w.pass(2);
      expect(checks('G') + checks('H') === 1, 'the limit did not hold one check');
      const queued = checks('G') ? 'H' : 'G';
      expect(w.db.checkIns(queued, 1).length === 0, 'the queued check was skipped, not queued');
      await w.release();
      await w.c.tick();
      expect(checks(queued) === 1, 'the queued check did not start when one ended');
      await w.release();
      expect(w.db.checkIns(queued, 1)[0]?.value === 5, 'the queued check was not counted');
      return w;
    } },
  { name: 'a question on another line stops nothing; one on the proof\'s own line holds it',
    async run(make) {
      const lines = ['Posts have 3 reads [reads]', 'Errors stay at 0 [errors]'], proofs = { 1: typed(), 2: typed() };
      const ask = (db, watch) => db.addEntry({ ticket: 'G', kind: 'question', round: 1, body: { text: 'Keep watching?', choices: [{ label: 'Keep watching' }], watch } });
      const w = make({ lines, proofs, read: () => ({ value: 1 }) });
      ask(w.db, []);
      await w.pass();
      await w.later(HOUR);
      expect(w.reads()[0]?.outputs.due.proofs.map(p => p.line).join() === '1,2', 'a question on no proof line stopped a proof');
      const v = make({ lines, proofs, read: () => ({ value: 1 }) });
      ask(v.db, [2]);
      await v.pass();
      await v.later(HOUR);
      expect(v.reads()[0]?.outputs.due.proofs.map(p => p.line).join() === '1', 'a question on line 2 did not hold its proof');
      expect(v.db.checkIns('G', 2).length === 0, 'the held proof took a check-in');
      return w;
    } },
  { name: 'red, not yet: the why step runs and nothing is filed',
    async run(make) {
      const w = make({ read: down, why: () => [{ line: 1, pick: 'not-yet', reason: 'the source restarts at the top of the hour' }] });
      await w.pass();
      await w.later(HOUR);
      expect(w.whys().length === 1, 'the why step did not run on a red proof');
      expect(w.filedWork().length === 0, 'a ticket was filed for "not yet"');
      expect(w.line().mark?.lock === undefined, 'the proof was locked');
      return w;
    } },
  { name: 'red, work missing: one ticket, the proof locks, and it is checked again when the ticket is done',
    async run(make) {
      const w = make({ read: down, why: () => [{ line: 1, pick: 'work', reason: 'the reads route was removed', ticket: { title: 'Bring back the reads route', body: 'The route is gone.\n\nDone when:\n- It answers' } }] });
      await w.pass();
      await w.later(HOUR);
      const [t, ...more] = w.filedWork();
      expect(t && !more.length && t.line === 1, `not one ticket under the line (${w.filedWork().length})`);
      expect(w.line().mark?.lock === 1, 'the proof did not lock on its ticket');
      await w.later(HOUR);
      expect(w.reads().length === 1, 'a locked proof was read');
      close(w.db, t.id);
      await w.later(MINUTE);
      expect(w.reads().length === 2, 'the proof was not checked again when its ticket was done');
      return w;
    } },
  { name: 'red, cannot read: an unread check-in, and a ticket only when the same reason repeats',
    async run(make) {
      const w = make({ read: down, why: () => [{ line: 1, pick: 'unread', reason: `the source answered 503 at ${new Date(w.clock.now).toISOString()}` }] });
      await w.pass();
      await w.later(HOUR);
      expect(w.db.checkIns('G', 1).at(-1)?.unread === true, 'no unread check-in');
      expect(w.filedWork().length === 0, 'the first unread filed a ticket');
      const reads = () => w.db.checkIns('G', 1).filter(x => x.unread === true).length;
      for (let i = 0; i < 40 && !w.filedWork().length; i++) {
        expect(reads() < 7, 'no ticket came by the sixth unread read');
        await w.later(2 * HOUR); // an unread read waits twice its clock
      }
      expect(w.filedWork().length === 1, 'the repeated reason did not file one ticket');
      expect(reads() >= 6, `the ticket came at ${reads()} unread reads, before the same count as other unread proofs`);
      return w;
    } },
  { name: 'red, proof is wrong: a corrected proof that loosens asks the owner, and his "Loosen it" saves it',
    async run(make) {
      // The old proof is a judged-text number target, kept as stored. The corrected one is a judged-text "yes": a new target kind, which cannot be compared, so it is a loosening.
      const yes = { ...typed(), target: 'yes', source: { ...SRC, question: 'Were the reads counted the new way and enough?' } };
      const w = make({ read: down, why: () => [{ line: 1, pick: 'wrong', reason: 'the metric was renamed', proof: yes }] });
      await w.pass();
      await w.later(HOUR);
      const [q] = w.db.entries('G', 'question');
      expect(q && /Loosen the proof of line 1/.test(q.body.text), 'a looser target did not ask the owner');
      expect(w.line().proof.target.number === 3, 'the looser target was saved before the answer');
      answer(w.db, 'G', { round: q.round, choice: LOOSEN });
      await w.pass(1);
      expect(w.line().proof.target === 'yes' && w.line().edits.at(-1).by === 'owner', 'the owner\'s "Loosen it" did not save it');
      return w;
    } },
  { name: 'an edit through the edit route counts again from the stored check-ins',
    async run(make) {
      const w = make({ proofs: { 1: typed({ source: PAGE, window: { count: 12, unit: 'hours', reason: 'a day of reads' } }) } });
      w.db.addCheckIns('G', 1, Array.from({ length: 12 }, (_, i) => ({ value: i < 9 ? 1 : 4, made: T0 + i * HOUR })));
      w.clock.now = T0 + 11 * HOUR + MINUTE; // the last 3 check-ins (4 each) span 2 hours: the 12-hour window waits, a 2-hour one is met
      const srv = createApi(w.db, {}).listen(0, '127.0.0.1');
      try {
        await new Promise(ok => srv.once('listening', ok));
        const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/G/lines/1/proof`, { method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ by: 'owner', proof: typed({ source: PAGE, window: { count: 2, unit: 'hours', reason: 'reads that hold two hours' } }) }) });
        const b = await r.json();
        expect(r.status === 200, `the edit route answered ${r.status}`);
        expect(b.state === 'met' && w.line().mark?.state === 'met', 'the edit did not count the stored check-ins again');
        expect(b.checkIns?.length === 12, 'a check-in was lost');
      } finally { srv.close(); }
      return w;
    } },
  { name: 'a chained proof is woken by "proof met"',
    async run(make) {
      const w = make({ lines: ['Reads arrive [reads]', 'Readers return [returns]'], proofs: { 1: typed({ number: 1 }), 2: typed({ number: 1, trigger: { type: 'event', event: 'proof-met', line: 'reads' } }) }, read: () => ({ value: 1 }) });
      await w.pass();
      await w.later(HOUR);
      expect(w.reads()[0]?.outputs.due.proofs.map(p => p.line).join() === '1', 'the chained proof was read before its chain');
      expect(w.line(1).state === 'met', 'line 1 was not met');
      await w.pass();
      expect(w.reads()[1]?.outputs.due.proofs.map(p => p.line).join() === '2', '"proof met" did not wake the chained proof');
      expect(w.line(2).state === 'met', 'the chained proof was not counted');
      return w;
    } },
  { name: 'a chained proof missed once and locked by a ticket another step filed is checked once at the unlock',
    async run(make) {
      const w = make({ lines: ['Reads arrive [reads]', 'Readers return [returns]'], proofs: { 1: typed({ number: 1 }), 2: typed({ number: 5, trigger: { type: 'event', event: 'proof-met', line: 'reads' } }) },
        read: () => ({ value: 1 }), why: () => [{ line: 2, pick: 'not-yet', reason: 'readers come back over the week' }] });
      await w.pass();
      await w.later(HOUR);
      await w.pass();
      expect(w.reads().length === 2 && w.line(2).state !== 'met', `the chained proof was not read once and missed (${w.reads().length} reads)`);
      build(w.db, 'R1', 2); // the outcome's review files the fix, not the why step
      await w.later(HOUR);
      close(w.db, 'R1');
      await w.later(MINUTE);
      expect(w.reads().length === 3, `the proof was not checked at the unlock (${w.reads().length} reads)`);
      await w.later(HOUR);
      expect(w.reads().length === 3, 'the proof was checked again before a day passed');
      return w;
    } },
  { name: 'a first miss on a chained proof runs the why step, and "not yet" checks it again one day later',
    async run(make) {
      const w = make({ lines: ['Reads arrive [reads]', 'Readers return [returns]'], proofs: { 1: typed({ number: 1 }), 2: typed({ number: 5, trigger: { type: 'event', event: 'proof-met', line: 'reads' } }) },
        read: () => ({ value: 1 }), why: () => [{ line: 2, pick: 'not-yet', reason: 'readers come back over the week' }] });
      await w.pass();
      await w.later(HOUR);
      await w.pass();
      expect(w.whys().length === 1 && w.whys()[0].outputs.count?.red?.[0]?.state === 'missed', 'the first miss did not run the why step');
      const reads = w.reads().length;
      await w.later(DAY - HOUR);
      expect(w.reads().length === reads, 'the proof was checked again before a day passed');
      await w.later(HOUR);
      expect(w.reads().length === reads + 1, '"not yet" did not check the proof again one day later');
      return w;
    } },
];

// Each case's result: { name, ok, why? }. A case that throws fails with its message; its scratch store is closed after it.
// make: the scratch engine each case starts (scratch; a test passes a broken one).
export async function runScenarios(cases = CASES, { make = scratch } = {}) {
  const out = [];
  for (const k of cases) {
    let w = null;
    try { w = await k.run(make); out.push({ name: k.name, ok: true }); }
    catch (e) { out.push({ name: k.name, ok: false, why: String(e?.message ?? e).split('\n')[0] }); }
    finally { try { w?.db.close(); } catch { /* already closed */ } }
  }
  return out;
}

// One line for each case, then `yes` when all pass, else `no`.
export const scenarioLines = results => [...results.map(r => (r.ok ? `pass\t${r.name}` : `fail\t${r.name}: ${r.why}`)), results.length && results.every(r => r.ok) ? 'yes' : 'no'];
