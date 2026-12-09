// The job runner. A job is a typed runbook of code, agent, wait and workflow steps.
// Steps are durable: a finished step never runs again, so a crash resumes at the first unfinished step.
import { assertValid } from './schema.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { takeInstructions, giveInstructions, raise, classOf, answerInstruction } from './questions.mjs';
import { httpError } from './http-error.mjs';
import { settleGenerated, branchFor } from '../adapters/agent/worktree.mjs';
import { billingHold, billingKey } from './router.mjs';
import { classify, isLocalFault, isServerFault } from './error-kind.mjs';

const TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain' };
const typeOf = f => TYPES[extname(f).toLowerCase()] ?? 'application/octet-stream';
// The repository paths a ticket's text names: words with a slash or a file extension, never a link.
const namedPaths = text => [...new Set(String(text).split(/[\s`'"()<>,;]+/)
  .map(w => w.replace(/[.:]+$/, '')).filter(w => !w.includes('://') && /^[\w.-]+(\/[\w.-]*)*$/.test(w) && (w.includes('/') || /\w\.[a-z]{1,5}$/i.test(w))))];

export const TRANSIENT_TRIES = DEFAULT_POLICY.transientTries; // a name for callers; the value is the policy default

// The kind of a step's error, which decides retry or stop: transient (the step waits and tries again), conflict and
// checks-failed (the run goes back to fix them), billing (the code host would not run the checks: the run stops and its
// repository takes no new work until the owner answers), refused (a push the remote turned away), silent (a process
// alive with no output past its limit: stopped as hung), or fatal. An adapter sets the kind on its error; an error
// with none is fatal.
export const kindOf = classify;

// The wait before try n+1 after n short faults in a row: base, doubled each time, at most max (the policy values by default).
export const backoff = (n, base = DEFAULT_POLICY.stepBackoff, max = DEFAULT_POLICY.stepBackoffMax) => Math.min(base * 2 ** Math.max(0, n - 1), max);

// A step output larger than the cap is kept as its first part, marked as cut.
function capOutput(out, cap = DEFAULT_POLICY.outputCap) {
  if (out === undefined) return null;
  const json = JSON.stringify(out);
  if (json === undefined || json.length <= cap) return out ?? null;
  const text = typeof out === 'string' ? out : json;
  // keepOpen survives the cut: it says why the run ends open.
  return { truncated: true, bytes: Buffer.byteLength(json), head: text.slice(0, cap), ...(out?.keepOpen ? { keepOpen: true } : {}) };
}

// A run's runbook with every runbook it reaches through workflow steps copied in (`children`), so a resume after an
// edit or a delete of a child runbook runs the steps the run started with.
export function bundleOf(runbooks, job) {
  const top = runbooks?.[job];
  if (!top) return top;
  const children = {};
  const walk = rb => { for (const s of rb.steps ?? []) if (s.kind === 'workflow' && !children[s.workflow] && runbooks[s.workflow]) { children[s.workflow] = runbooks[s.workflow]; walk(runbooks[s.workflow]); } };
  walk(top);
  return Object.keys(children).length ? { ...top, children } : top;
}

// A call that never settles must not hold its lane slot for ever (the heartbeat keeps its claim alive): past `limit` ms
// it fails with an error of `kind` (transient: the step waits and tries again). No limit (0 or none) leaves the call as it is.
export async function withDeadline(call, limit, what, onLate, kind = 'transient') {
  if (!(limit > 0)) return call();
  limit = Math.min(limit, 2 ** 31 - 1); // a larger timer delay fires after 1 ms
  let stuck;
  try {
    return await Promise.race([call(), new Promise((_, no) => { stuck = setTimeout(() => { onLate?.(); no(Object.assign(new Error(`${what} did not finish within ${Math.round(limit / 1000)} s`), { kind })); }, limit); })]);
  } finally { clearTimeout(stuck); }
}
// The runner's last bound on an agent step is the limit the adapter reports for it (agent.limitMs(step)) plus two kill
// graces. An adapter that reports none gets the step's own time or the policy's.

export async function runJob(db, { run, runbook, ticket, runbooks = {}, code = {}, waits = {}, adapters = {}, rules = {}, shouldStop = () => false, policy = {}, cap = policy.outputCap ?? DEFAULT_POLICY.outputCap, resumes = policy.resumes ?? DEFAULT_POLICY.resumes, scope = '' }) {
  assertValid('runbook', (({ children, ...rb }) => rb)(runbook)); // `children` is the run's own copy of the runbooks it reaches (bundleOf), not a runbook field
  const outputs = {};
  for (const step of runbook.steps) {
    // A nested run of a runbook is scoped to the step that runs it, so a runbook twice in one run keeps two sets of rows.
    const sid = `${scope}${runbook.id}/${step.id}`;
    const prior = db.step(run, sid);
    if (prior?.state === 'done') { outputs[step.id] = prior.output; continue; }
    if (shouldStop()) return { state: 'interrupted', step: sid };
    // A code step's settings sit in its `with` block; the step's own fields win.
    const ctx = { db, run, ticket, outputs, key: `${run}/${sid}`, step: { ...step.with, ...step } };
    if (step.kind === 'wait') {
      const check = waits[step.until] ?? (() => { throw new Error(`no wait check: ${step.until}`); });
      let met;
      try { met = await withDeadline(() => check(ctx), step.timeout ? step.timeout * 1000 : policy.stepTimeout, `wait ${step.until}`); }
      catch (e) {
        if (isLocalFault(e)) throw e; // a locked or full database or disk: the job ends, the claim lapses, the run starts again
        // A short fault (network, a 5xx, a GraphQL error, a rate limit) never fails a wait: the step waits and
        // checks again after a backoff that grows with each fault in a row.
        // A run of them longer than limits.transientTries fails the step, as a code step does.
        if (kindOf(e) === 'transient') return transientLeft(prior, policy, e) ? holdTransient(db, { run, sid, prior, e, policy }) : failStep(db, run, sid, e, rules.classes);
        // A billing refusal is no fault of the branch: no agent round. One question per repository tells the owner once; its finding entry is the hold.
        if (kindOf(e) === 'billing') {
          if (!billingHold(db, ticket.repo)) {
            const round = await raise(db, ticket.id, { text: `The code host would not run the checks${ticket.repo ? ` of ${ticket.repo}` : ''} for the account's billing: ${String(e.message ?? e)}. No new work starts there until the billing is fixed. Answer once it is.`, choices: ['Billing fixed'], class: 'money', suggestion: 'Fix the billing, then answer Billing fixed', evidence: String(e.message ?? e) }, adapters, rules);
            db.addEntry({ ticket: ticket.id, kind: 'finding', key: `${billingKey(ticket.repo)}${db.keyed(billingKey(ticket.repo)).length + 1}`, body: { repo: ticket.repo ?? null, round, error: String(e.message ?? e) } });
          }
          return failStep(db, run, sid, e, rules.classes);
        }
        // A conflict sends the run back to an earlier step (onConflict), with an instruction to rebase.
        // Failed checks go back the same way, with the failing checks named.
        // A conflict only in generated files (lock files, changelogs) is settled here, with no session: the wait checks again.
        const cwd = e?.conflict && (await adapters.agent?.dir?.({ run, ticket }));
        if (cwd && transientLeft(prior, policy, e) && (await settleGenerated({ cwd, timeout: policy.pushTimeout, branch: branchFor(ticket.id, adapters.agent.branchPrefix), generated: rules.generated, base: rules.agentBase, remote: rules.agentRemote, push: () => (adapters.githubFor?.(ticket) ?? adapters.github).push({ branch: branchFor(ticket.id, adapters.agent.branchPrefix), cwd, base: rules.agentBase, remote: rules.agentRemote, ticket: ticket.id }) }).catch(() => false))) return holdTransient(db, { run, sid, prior, e, policy });
        // A fix round that left the pull request's head as it was runs the failed jobs again, once, instead of a new
        // agent round (a flaky job, or a fault outside the branch). The heads before and after are recorded.
        if (e?.checksFailed && e.head) {
          const before = db.entries(ticket.id, 'instruction').filter(x => x.key.startsWith(`redo:${run}:${sid}:`)).at(-1)?.body.head;
          if (before === e.head && db.addEntry({ ticket: ticket.id, kind: 'finding', key: `rerun:${run}:${sid}:${e.head}`, body: { rerun: e.pr, before, after: e.head } })) {
            await (adapters.githubFor?.(ticket) ?? adapters.github).rerunFailed(e.pr);
            db.setStep(run, sid, 'waiting', check.wake ? { wake: check.wake } : null);
            return { state: 'waiting', step: sid };
          }
        }
        if ((e?.conflict || e?.checksFailed) && step.onConflict) {
          const r = redo(db, { run, runbook, ticket, step, sid, scope, to: step.onConflict, head: e.head,
            text: e.conflict
              ? `The pull request conflicts with main. Fetch origin, rebase this branch on origin/main, resolve the conflicts, run the tests again and commit. ${String(e.message ?? e)}`
              : `The pull request's checks failed. Read each failing check's log (gh pr checks, gh run view --log-failed), fix the cause in this branch, run those tests again and commit. ${String(e.message ?? e)}` });
          if (r) return r;
        }
        return failStep(db, run, sid, e, rules.classes);
      }
      // The waiting step names the events that wake it (its check's `wake`); the controller checks it again only then.
      if (!met) { db.setStep(run, sid, 'waiting', check.wake ? { wake: check.wake } : null); return { state: 'waiting', step: sid }; }
      db.setStep(run, sid, 'done', true); db.clearAlarm('engine:outage'); outputs[step.id] = true; continue;
    }
    // A step left 'running' was cut off by a crash or a kill. It runs again, but not forever.
    const limit = (step.retries ?? 0) + 1 + resumes;
    if (step.kind !== 'workflow' && prior?.state === 'running' && prior.attempts >= limit) {
      const error = `step cut off ${prior.attempts} times`;
      db.setStep(run, sid, 'failed', { error });
      return { state: 'failed', step: sid, error };
    }
    // Real work starts (after a wait or a redo): the ticket shows running.
    // A ticket the tracker already closed stays done while the run finishes.
    if (step.kind !== 'workflow' && db.ticket(ticket.id)) db.refreshStage(ticket.id);
    // A step that asked the owner resumes with the answer as an instruction for its agent.
    if (prior?.state === 'waiting' && prior.output?.asked) {
      const a = db.entries(ticket.id, 'answer').find(x => x.round === prior.output.asked);
      if (a) db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `answer:${ticket.id}:${prior.output.asked}`, body: { text: answerInstruction(prior.output.question, a.body?.choice, a.body?.text) } });
    }
    let tries = 0;
    for (;;) {
      db.setStep(run, sid, 'running');
      try {
        let out;
        if (step.kind === 'code') {
          const fn = code[step.run];
          if (!fn) throw new Error(`no code step: ${step.run}`);
          // A supplied command is an input of the run: a resumed run whose command changed records the change.
          if (step.command) db.recordInputs(run, step.id, { command: step.command });
          // A step that never settles must not hold its lane slot for ever (its heartbeat keeps the claim alive): it
          // fails after its own `timeout` or the policy's step timeout. A step with a command has its own kill at
          // that time, so this runs a little later.
          const limit = step.timeout ? step.timeout * 1000 : policy.stepTimeout;
          out = await withDeadline(() => fn(ctx), limit > 0 ? limit + (step.command ? Math.min(limit, 10_000) : 0) : 0, `step ${step.id}`, undefined, 'fatal');
        } else if (step.kind === 'agent') {
          if (!adapters.agent) throw new Error('no agent adapter');
          // Ticket text that changed since the run's last agent step is read again: this step gets the new text and a
          // note says so. Nothing started is cancelled.
          const live = db.ticket(ticket.id) ?? ticket;
          const lastBrief = db.runInputs(run).filter(i => i.role === 'brief').at(-1);
          if (lastBrief && String(db.blob(lastBrief.hash)?.data) !== `${live.title ?? ''}\n${live.body ?? ''}`)
            db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `changed:${run}:${sid}:${live.updated}`, body: { text: 'The ticket text changed since your last step. Read the new text above and change your work to match it.' } });
          const taken = [];
          const instructions = takeInstructions(db, ticket.id, run, sid, taken);
          // The run package carries the kept lessons of the ticket's scope and the recent merges on the paths its text
          // names (a failed read leaves them out; the run goes on); lessons the agent returns are proposed for its repository.
          const hub = adapters.githubFor?.(ticket) ?? adapters.github;
          const merges = await Promise.resolve(hub?.recentMerges?.(namedPaths(`${live.title ?? ''}\n${live.body ?? ''}`))).catch(() => []) ?? [];
          const own = adapters.agent.limitMs?.(step);
          const agentLimit = Number.isFinite(own) ? own : step.timeout ? step.timeout * 1000 : policy.stepTimeout;
          // A deadline that fires aborts the agent's process group, so a retry never runs beside a live agent.
          const stop = new AbortController();
          out = await withDeadline(() => adapters.agent.run({ db, runbook, step, index: step.index, ticket: live, run, outputs, instructions, lessons: db.lessonsFor(ticket).map(l => l.text), merges, signal: stop.signal }), agentLimit > 0 ? agentLimit + 2 * (policy.killGrace ?? DEFAULT_POLICY.killGrace) : 0, `agent step ${step.id}`, () => stop.abort());
          for (const text of Array.isArray(out?.lessons) ? out.lessons : []) if (typeof text === 'string' && text.trim())
            db.keepLesson({ text: text.slice(0, 300), scope: ticket.repo ? `repo:${ticket.repo}` : 'all', source: run });
          giveInstructions(db, ticket.id, run, sid, taken);
        } else if (step.kind === 'workflow') {
          const child = runbooks[step.workflow];
          if (!child) throw new Error(`no runbook: ${step.workflow}`);
          const res = await runJob(db, { run, runbook: child, ticket, runbooks, code, waits, adapters, rules, shouldStop, policy, cap, resumes, scope: `${sid}>` });
          if (res.state !== 'done') return res;
          out = res.outputs;
        }
        noteProof(db, ticket, `${run}:${step.id}`, out?.proof);
        out = capOutput(out, cap);
        db.setStep(run, sid, 'done', out); db.clearAlarm('engine:outage');
        outputs[step.id] = out;
        break;
      } catch (e) {
        if (isLocalFault(e)) throw e; // a locked or full database or disk: the job ends, the claim lapses, the run starts again
        noteProof(db, ticket, `${run}:${step.id}`, e?.proof);
        // A rate limit is not a failure: the step waits for the reset, then runs again; earlier steps stay done.
        if (e?.rateLimited || e?.retryAt) {
          db.setStep(run, sid, 'waiting', { retryAt: e.retryAt ?? null, error: String(e.message ?? e) });
          return { state: 'waiting', step: sid, retryAt: e.retryAt ?? null };
        }
        // A blocked agent is not a failure: it asks its question the way a review does (tracker and chat) and the
        // run waits for the answer.
        if (e?.blocked && e.question?.text) {
          // Its files (paths in its worktree) are stored as blobs; the question links them.
          const { files = [], ...q } = e.question;
          const attachments = files.map(f => ({ hash: db.putBlob(readFileSync(f), typeOf(f)), name: basename(f), type: typeOf(f) }));
          // A question needs a recommendation and its evidence (ask refuses a bare one). A blocked agent without them gets
          // one retry that says what is missing; a second bare question fails the step with that reason.
          const lacks = [!q.suggestion && 'a recommendation', !(Array.isArray(q.evidence) ? q.evidence.length : q.evidence) && 'its evidence'].filter(Boolean).join(' and ');
          if (lacks) {
            if (db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `ask-lacks:${run}:${sid}`, body: { text: `Your question left out ${lacks}. Ask it again with a suggestion (what you recommend) and its evidence.` } })) continue;
            return failStep(db, run, sid, Object.assign(new Error(`the blocked agent asked without ${lacks}`), { kind: 'fatal' }), rules.classes);
          }
          const round = await raise(db, ticket.id, { ...q, attachments }, adapters, rules);
          db.setStep(run, sid, 'waiting', { asked: round, question: e.question.text, error: String(e.message ?? e) });
          return { state: 'waiting', step: sid, asked: round };
        }
        // A short fault waits and tries again, a bounded number of times in a row; earlier steps stay done.
        if (kindOf(e) === 'transient' && transientLeft(prior, policy, e))
          return holdTransient(db, { run, sid, prior, e, policy });
        if (tries++ < (step.retries ?? 0)) continue;
        // A code step the repository refuses (a push its hooks reject) goes back to the agent with the reason (onFail).
        if (step.kind === 'code' && step.onFail) {
          const r = redo(db, { run, runbook, ticket, step, sid, scope, to: step.onFail,
            text: `The ${step.id} step failed. Fix the cause in this branch, run the repository's checks again and commit. Its output:\n${String(e.message ?? e).slice(0, 5000)}` });
          if (r) return r;
        }
        return failStep(db, run, sid, e, rules.classes);
      }
    }
  }
  return { state: 'done', outputs };
}

// The agent's proof of a session (its cost, usage and turns) is a record of the ticket, written once per session.
// The adapter returns it, on the output of a step that finished and on the error of one that did not.
function noteProof(db, ticket, at, proof) {
  if (proof) db.addEntry({ ticket: ticket.id, kind: 'proof', body: proof, key: `proof:${at}:${proof.sessionId}` });
}

// True while the step may wait out one more short fault in a row (limits.transientTries counts them). An outage (the
// network or the service is down) is no count: the step keeps waiting, with the capped back-off, until it ends.
function transientLeft(prior, policy = {}, e) {
  return isServerFault(e) || (prior?.state === 'waiting' ? prior.output?.tries ?? 0 : 0) < (policy.transientTries ?? DEFAULT_POLICY.transientTries) - 1;
}

// The step waits out a short fault: the controller resumes the run once retryAt has passed. `faults` grows the back-off
// with every fault in a row; `tries` counts only the faults that are no outage.
const OUTAGE_HOLDS = 12;
function holdTransient(db, { run, sid, prior, e, policy = {} }) {
  const was = prior?.state === 'waiting' ? prior.output ?? {} : {};
  const faults = (was.faults ?? was.tries ?? 0) + 1, tries = (was.tries ?? 0) + (isServerFault(e) ? 0 : 1);
  const retryAt = e?.retryAt ?? db.now() + backoff(faults, policy.stepBackoff, policy.stepBackoffMax);
  db.setStep(run, sid, 'waiting', { retryAt, tries, faults, kind: 'transient', error: String(e?.message ?? e) });
  // An outage that lasts is said once, for the engine (not each ticket); the next step that passes clears it.
  if (isServerFault(e) && faults >= OUTAGE_HOLDS) db.alarm({ key: 'engine:outage', text: `steps wait on a fault of the machine (${String(e?.message ?? e).slice(0, 200)})` });
  return { state: 'waiting', step: sid, retryAt, kind: 'transient' };
}

// A failed step and its run's result carry the error kind and the owner's class (from the install's list; a class
// outside it, or none, is 'other').
function failStep(db, run, sid, e, classes) {
  const error = String(e?.message ?? e), kind = kindOf(e), cls = classOf(e?.class, classes);
  db.setStep(run, sid, 'failed', { error, kind, class: cls });
  return { state: 'failed', step: sid, error, kind, class: cls };
}

// Send a run back to an earlier step with an instruction for its agent; the steps from there on run again in the
// same worktree. maxRedo (default 2) bounds the redos each step asks for in a run (a refused push and failed
// checks each have their own); null once it is used up.
function redo(db, { run, runbook, ticket, step, sid, scope = '', to, text, head }) {
  const target = runbook.steps.findIndex(s => s.id === to);
  const redos = db.entries(ticket.id, 'instruction').filter(x => x.key.startsWith(`redo:${run}:${sid}:`)).length;
  if (target < 0 || redos >= (step.maxRedo ?? 2)) return null;
  // The instruction and every step reset are one transaction: a cut part-way (a lost claim, SQLITE_BUSY, a crash)
  // leaves no redo at all, never a reset agent step with the push and pull request steps still done.
  db.tx(() => {
    db.addEntry({ ticket: ticket.id, kind: 'instruction', key: `redo:${run}:${sid}:${redos + 1}`, body: { text, ...(head ? { head } : {}) } });
    for (const s of runbook.steps.slice(target)) db.setStep(run, `${scope}${runbook.id}/${s.id}`, 'redo');
  });
  return { state: 'waiting', step: sid, redo: to };
}

// Move a run that is still live to its end state, and its ticket's stage with it in one transaction, so no reader
// sees the run ended with the ticket's stage from before. A run already cancelled keeps that state.
// Only a cancel ends as cancelled: the move to any other state applies to a running run, in the same statement, so a
// cancel that lands after the last check is never turned back into waiting, done or failed.
export function finishRun(db, id, state) {
  // A review that wrote more work or asked ends with the reason keep_open, written with the move to done.
  const keepOpen = state === 'done' && db.runSteps(id).some(s => s.output?.keepOpen === true);
  if (state === 'cancelled') return db.moveRun(id, ['running', 'cancelling'], state);
  return db.moveRun(id, ['running'], state, keepOpen ? { reason: 'keep_open' } : {}) || db.moveRun(id, ['cancelling'], 'cancelled');
}

// Run one claimed run to its next stop and write the result: done, waiting, failed, cancelled, or interrupted.
// The heartbeat renews the claim while a step runs, and it sees a cancel asked for from another process.
export async function executeRun(db, runId, engine, { ttl = (engine.policy ?? DEFAULT_POLICY).claimTtl, beat = Math.max(50, Math.floor(ttl / 3)), stopping = () => false, log = () => {}, onLost = () => {} } = {}) {
  const raw = db;
  const run = db.run(runId);
  const ticket = run && db.ticket(run.ticket);
  if (!run || !ticket) return { state: 'failed', error: `no run ${runId}` };
  const runbook = db.runbookOf(runId) ?? engine.runbooks?.[run.job]; // the run's own copy first; a run from before it stored one reads the live runbook
  if (!runbook) {
    finishRun(db, runId, 'failed'); log(`no runbook ${run.job}`);
    return { state: 'failed', error: `no runbook ${run.job}` };
  }
  let cancelled = false, lost = false;
  const epoch = run.epoch ?? 0;
  // The job's own handle: its step and entry writes are fenced by the epoch it holds, so a job that lost its run
  // (a sleep, a freeze) cannot write over the job that took it. onLost aborts the step in flight.
  db = raw.forRun(runId, epoch);
  const check = () => {
    if (raw.run(runId)?.state === 'cancelling') cancelled = true;
    else if (!raw.renewClaim(runId, epoch, ttl)) { if (!lost) { lost = true; try { onLost(); } catch {} } } // another controller took this run: stop, write nothing more
  };
  check();
  // A beat that cannot reach the database (busy, locked) is not a lost claim yet; one that stays failed for a whole ttl
  // is: by then the claim has lapsed and another controller may hold the run.
  let failedSince = null;
  const timer = setInterval(() => {
    try { check(); failedSince = null; }
    catch {
      failedSince ??= Date.now();
      if (!lost && Date.now() - failedSince > ttl) { lost = true; try { onLost(); } catch {} }
    }
  }, beat);
  timer.unref?.();
  let res;
  try {
    res = await runJob(db, { run: runId, runbook, ticket, runbooks: runbook.children ?? engine.runbooks, code: engine.code, waits: engine.waits, adapters: engine.adapters?.tracker ? { ...engine.adapters, tracker: engine.adapters.tracker.forDb?.(db) ?? engine.adapters.tracker } : engine.adapters, rules: engine.rules, policy: engine.policy, shouldStop: () => cancelled || lost || stopping() });
  } catch (e) {
    if (isLocalFault(e)) {
      // The cut-off step is marked interrupted, as a planned stop does, so the fault does not use up its resume budget.
      try { raw.interruptSteps(runId); } catch {}
      throw e; // a locked or full database or disk: the claim lapses and the run starts again
    }
    res = { state: 'failed', error: String(e.message ?? e) };
  } finally {
    clearInterval(timer);
  }
  if (db.run(runId)?.state === 'running' && db.run(runId).epoch !== epoch) lost = true;
  if (lost) { log(`${runId} lost its claim`); return { state: 'lost' }; }
  if (db.run(runId)?.state === 'cancelling') cancelled = true;
  if (cancelled) {
    finishRun(db, runId, 'cancelled');
    res = { state: 'cancelled' };
  } else if (res.state === 'done') {
    // A review that wrote more work or asked keeps its outcome open (a keepOpen step output): it waits for its
    // children or the answer. The derived stage reads that.
    finishRun(db, runId, 'done');
  }
  else if (res.state === 'waiting') finishRun(db, runId, 'waiting');
  else if (res.state === 'interrupted') {
    // Shut down between steps: the run keeps its claim state so the next start resumes it at once.
    db.moveRun(runId, ['running'], 'interrupted');
  } else { db.addEntry({ ticket: ticket.id, kind: 'finding', body: { kind: 'fatal', class: 'other', ...res } }); finishRun(db, runId, 'failed'); }
  // A run that ended (done, failed or cancelled) gives its worktree back; its
  // branch stays for the open pull request. A removal that fails changes nothing about how the run ended.
  if (['done', 'failed', 'cancelled'].includes(res.state)) {
    try { await engine.adapters?.agent?.finish?.({ run: runId, done: res.state === 'done', ticket }); }
    catch (e) { log(`${runId} worktree not removed: ${e.message ?? e}`); }
  }
  log(`${ticket.id} ${res.state}`);
  return res;
}

// Ask a run to stop. A run with a live job is marked 'cancelling' and its job stops; any other run ends now.
export function cancelRun(db, id) {
  const run = db.run(id);
  if (!run) throw httpError(404, 'no run');
  // A repeat of a cancel (a lost response, a retry) is the same success: the run is already going or gone that way.
  // An owner's cancel is authoritative: a run the engine is withdrawing ends as a plain cancel (stopped), not as a withdrawal the planner restarts.
  if (run.state === 'cancelling' && run.end_reason === 'withdrawn') db.moveRun(id, ['cancelling'], 'cancelling', { reason: null });
  if (['cancelling', 'cancelled'].includes(run.state)) return { ok: true, state: run.state };
  const to = run.state === 'running' ? 'cancelling' : ['waiting', 'interrupted'].includes(run.state) ? 'cancelled' : null;
  if (to && db.moveRun(id, to === 'cancelling' ? ['running'] : ['waiting', 'interrupted'], to)) { db.wake(); return { ok: true, state: to }; } // the job gets its SIGTERM now
  // The run moved between the read and the write (the controller won the race): report where it is now.
  const now = db.run(id).state;
  if (['cancelling', 'cancelled'].includes(now)) return { ok: true, state: now };
  throw httpError(409, `run is ${now}`, { details: { state: now } });
}
