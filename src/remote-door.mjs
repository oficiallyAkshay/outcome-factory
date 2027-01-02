// The ticket door for a job process. A job runs in its own process and holds no API server, so its adapters have no `door`
// (src/end-checks.mjs filePlan). This door sends the plan to the serving engine's POST /api/filing, the same call the
// `outcome-factory file` command makes, and gives back the same answer: { status, faults, notes, receipt }.
import { running } from './claim.mjs';
import { sleep } from './time.mjs';

// One call to a serving engine's API, with its token: the one place a local client builds an engine request.
export const engineCall = (engine, path, { method = 'GET', body, headers, fetchImpl = fetch } = {}) => fetchImpl(`${engine.url ?? `http://127.0.0.1:${engine.port}`}${path}`, {
  method,
  headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }), ...(engine.token && { authorization: `Bearer ${engine.token}` }) },
  ...(body !== undefined && { body: JSON.stringify(body) }),
});

// An engine that restarts for an update is not serving for a moment: wait and send again. The plan's key makes a second send
// safe: it files nothing twice.
export const remoteDoor = ({ home, fetchImpl = fetch, running: findEngine = running, wait = Number(process.env.OF_FILE_WAIT_MS ?? 300_000), poll = Number(process.env.OF_FILE_POLL_MS ?? 2000), onWait, ownRun = false } = {}) => async plan => {
  const until = Date.now() + wait;
  let said = false, away = false;
  for (;;) {
    const engine = await findEngine({ home, fetchImpl });
    if (engine) {
      let r;
      try { r = await engineCall(engine, '/api/filing', { method: 'POST', body: plan, fetchImpl, ...(ownRun && { headers: { 'x-of-engine-plan': '1' } }) }); }
      catch { r = null; } // the engine went away as it was sent to: wait for it
      if (r) {
        const answer = await r.json().catch(() => ({}));
        if (answer.engineAway || (!answer.receipt && answer.error === 'engine away') || r.headers?.get?.('x-engine-away') === 'true') away = true; // the front process is up and the engine behind it is not: the same wait as no engine; a front of an older build answers the words only, with no flag, and waits the same
        else {
          // The engine refused the body of the plan before it read it (a field of the wrong type): the plan is the agent's to fix, so
          // it comes back as a refusal the build is sent back with, as a plan the check refuses is, never as a fault of the door.
          if (!answer.receipt && r.status === 400 && /^body is invalid:/.test(answer.error ?? '')) return { status: 'refused', faults: [{ ticket: 'plan', text: answer.error }], notes: [], receipt: { rows: [] } };
          if (!answer.receipt) throw new Error(answer.error ?? `the engine answered ${r.status}`);
          return answer;
        }
      }
    }
    if (Date.now() >= until) {
      if (away) throw Object.assign(new Error('the engine stayed away for the whole wait: start it again, then file the plan again'), { faultCause: 'engine-away' });
      throw new Error('no engine serves here: start it with outcome-factory serve, then file the plan again');
    }
    if (!said) { said = true; onWait?.(wait); }
    await sleep(poll);
  }
};
