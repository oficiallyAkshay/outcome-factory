// The job runner. A job is a typed runbook of code, agent, wait and workflow steps.
// Steps are durable: a finished step never runs again, so a crash resumes at the first unfinished step.
import { assertValid } from './schema.mjs';
import { takeInstructions } from './questions.mjs';

export async function runJob(db, { run, runbook, ticket, runbooks = {}, code = {}, waits = {}, adapters = {} }) {
  assertValid('runbook', runbook);
  const outputs = {};
  for (const step of runbook.steps) {
    const sid = `${runbook.id}/${step.id}`;
    const prior = db.step(run, sid);
    if (prior?.state === 'done') { outputs[step.id] = prior.output; continue; }
    const ctx = { db, run, ticket, outputs, step };
    if (step.kind === 'wait') {
      let met;
      try { met = await (waits[step.until] ?? (() => { throw new Error(`no wait check: ${step.until}`); }))(ctx); }
      catch (e) { db.setStep(run, sid, 'failed', { error: String(e.message ?? e) }); return { state: 'failed', step: sid, error: String(e.message ?? e) }; }
      if (!met) { db.setStep(run, sid, 'waiting'); return { state: 'waiting', step: sid }; }
      db.setStep(run, sid, 'done', true); outputs[step.id] = true; continue;
    }
    let tries = 0;
    for (;;) {
      db.setStep(run, sid, 'running');
      try {
        let out;
        if (step.kind === 'code') {
          const fn = code[step.run];
          if (!fn) throw new Error(`no code step: ${step.run}`);
          out = await fn(ctx);
        } else if (step.kind === 'agent') {
          if (!adapters.agent) throw new Error('no agent adapter');
          const instructions = takeInstructions(db, ticket.id, run, sid);
          out = await adapters.agent.run({ db, step, index: step.index, ticket, run, outputs, instructions });
        } else if (step.kind === 'workflow') {
          const child = runbooks[step.workflow];
          if (!child) throw new Error(`no runbook: ${step.workflow}`);
          const res = await runJob(db, { run, runbook: child, ticket, runbooks, code, waits, adapters });
          if (res.state !== 'done') return res;
          out = res.outputs;
        }
        db.setStep(run, sid, 'done', out ?? null);
        outputs[step.id] = out ?? null;
        break;
      } catch (e) {
        if (tries++ < (step.retries ?? 0)) continue;
        db.setStep(run, sid, 'failed', { error: String(e.message ?? e) });
        return { state: 'failed', step: sid, error: String(e.message ?? e) };
      }
    }
    if (db.renew) db.renew(run);
  }
  return { state: 'done', outputs };
}
