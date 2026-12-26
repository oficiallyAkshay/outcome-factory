// The ticket door for a job process. A job runs in its own process and holds no API server, so its adapters have no `door`
// (src/end-checks.mjs filePlan). This door sends the plan to the serving engine's POST /api/filing, the same call the
// `outcome-factory file` command makes, and gives back the same answer: { status, faults, notes, receipt }.
import { running } from './claim.mjs';
import { sleep } from './time.mjs';

// An engine that restarts for an update is not serving for a moment: wait and send again. The plan's key makes a second send
// safe: it files nothing twice.
export const remoteDoor = ({ home, fetchImpl = fetch, wait = Number(process.env.OF_FILE_WAIT_MS ?? 300_000), poll = Number(process.env.OF_FILE_POLL_MS ?? 2000) } = {}) => async plan => {
  const until = Date.now() + wait;
  for (;;) {
    const engine = await running({ home, fetchImpl });
    if (engine) {
      let r;
      try { r = await fetchImpl(`${engine.url ?? `http://127.0.0.1:${engine.port}`}/api/filing`, { method: 'POST', headers: { 'content-type': 'application/json', ...(engine.token && { authorization: `Bearer ${engine.token}` }) }, body: JSON.stringify(plan) }); }
      catch { r = null; } // the engine went away as it was sent to: wait for it
      if (r) {
        const answer = await r.json().catch(() => ({}));
        if (!answer.receipt) throw new Error(answer.error ?? `the engine answered ${r.status}`);
        return answer;
      }
    }
    if (Date.now() >= until) throw new Error('no engine serves here to file the plan');
    await sleep(poll);
  }
};
