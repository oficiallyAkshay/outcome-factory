// A breaking step is diagnosed from its own run record before the owner is asked "Try again, or drop it?" (owner: breaks are
// diagnosed first). The cause decides who acts:
//  - engine: the fault is in the engine or a runbook (a once-only send-back used up by an earlier round of the same run, a RESULT
//    line of the wrong shape after its resends). One fix ticket is filed under the config's `filing.alarms` outcome, and the ticket
//    waits on it. No question.
//  - rebase: the pull request branch cannot be brought up to date, or still conflicts after its resolve rounds. The fix is known: the build is sent back
//    once with the rebase and the cause named. A repeat is an engine cause.
//  - engine, too: a pull request's checks that still fail after the build's fix rounds, each sent with the failing log (OSS-3372:
//    the answer to a failed check is always to retry, never "Try again or drop it").
//  - owner: the fault is in one of the owner's classes (money, client data, brand, security, release). The question is posted with
//    the cause named.
// Any other fault (no cause found) asks as before.
import { faultOf } from './stage.mjs';
import { isShapeFault } from '../adapters/agent/result.mjs';
import { writeFix } from './fixes.mjs';
import { ringOf, ringText, waitLink } from './ring.mjs';
import { ended } from './board-facts.mjs';

// A branch the host cannot bring up to date, or a pull request that still conflicts after its resolve rounds (src/runner.mjs CONFLICT_ROUNDS).
const UPDATE_CONFLICT = /cannot update (?:the )?(?:pr|pull request) branch due to conflicts|^merge conflict on pull request \d+/i;
const SENT_BACK = /^([a-z][\w-]*):(.+)$/;
const CHECKS_FAILED = /^checks failed on pull request \d+/i;

// The send-backs that may be given once (refuse keys `<kind>:<run>:<sid>`) and the redo instructions of this run, in the order given.
function record(db, ticket, run, sid) {
  const given = db.entries(ticket, 'instruction');
  const once = [], redos = [];
  given.forEach((x, i) => {
    const m = SENT_BACK.exec(x.key ?? '');
    if (!m || ['g', 'answer', 'changed'].includes(m[1])) return;
    if (m[1] === 'redo' && m[2].startsWith(`${run}:`)) redos.push({ at: i, text: String(x.body?.text ?? '') });
    else if (m[2] === `${run}:${sid}`) once.push({ at: i, kind: m[1] });
  });
  return { once, redos };
}

// The cause of a failed step, read from the run's record: { where, kind, cause } or null when none is found.
export function diagnose(db, { ticket, run, sid, error, kind, class: cls, failed, shape }) {
  if (failed) return null; // the agent said why itself: its own question carries that
  const text = String(error ?? '');
  if (cls && cls !== 'other') return { where: 'owner', kind: cls, cause: `This is in the ${cls} class, which only you decide. ${text.slice(0, 300)}` };
  if (shape) {
    const { once, redos } = record(db, ticket, run, sid);
    const first = once[0], redo = first && redos.find(r => r.at > first.at);
    if (redo) {
      const step = sid.split('/').at(-1);
      const screens = db.runInputs(run).filter(i => i.step === step && i.role === 'screens').length;
      return { where: 'engine', kind: `once-only:${first.kind}`, cause: `The ${first.kind} send-back is given once in a run. It was used in an earlier round of this run, and then a redo ran the build again ("${redo.text.slice(0, 120)}"). The same fault in the redo found the send-back used up, so the run stopped${screens ? `, though the build gave its screenshots ${screens} time${screens > 1 ? 's' : ''} earlier in this run` : ''}.` };
    }
  }
  if (isShapeFault(text)) return { where: 'engine', kind: 'result-shape', cause: `The agent's RESULT line had the wrong shape after every resend: ${text.slice(0, 300)}. The runbook or the result check does not get the agent to a valid line.` };
  if (kind === 'checks-failed' || CHECKS_FAILED.test(text)) {
    const rounds = record(db, ticket, run, sid).redos.filter(r => r.text.startsWith("The pull request's checks failed")).length;
    const why = rounds ? `still failed after ${rounds} fix round${rounds === 1 ? '' : 's'} of the build, each sent with the failing log` : 'failed, and the runbook sends this step back to no build step for a fix round';
    return { where: 'engine', kind: 'checks-failed', cause: `The pull request's checks ${why}: ${text.slice(0, 300)}. The build does not get its branch to green checks.` };
  }
  if (UPDATE_CONFLICT.test(text)) return { where: 'rebase', kind: 'update-conflict', cause: `The pull request branch cannot be brought up to date with main because it conflicts: ${text.slice(0, 300)}` };
  return null;
}

// File one engine fix ticket for the cause through the one fix writer (src/fixes.mjs, kind engine; it reuses the open one filed for
// the same cause) and make the ticket wait on it. A fix under another outcome links the two outcomes (src/ring.mjs waitLink): the
// ticket's whole outcome waits on the outcome that holds the fix, so a shared fix makes each outcome it serves wait. Returns the fix
// ticket's id, or null when nothing can be filed (no tracker, or no open `filing.alarms` outcome) or the wait would close a loop
// between outcomes: the caller asks.
export async function fileFix(db, { ticket, run, sid, error, found }, adapters = {}, rules = {}) {
  const tracker = adapters.tracker, into = rules.filing?.alarms, head = into?.under && db.ticket(into.under);
  if (!tracker?.create || !head || ended(head)) return null;
  const { id: fix } = await writeFix(db, adapters, 'engine', { ticket, run, sid, error, found, into, fault: faultOf(error) });
  const all = db.tickets(), l = waitLink(all, ticket, fix), cur = db.ticket(l.waiter);
  if (!(cur.blockers ?? []).includes(l.blocker)) {
    const ring = ringOf(all, l.waiter, l.blocker);
    if (ring) {
      db.addEntry({ ticket, kind: 'finding', key: `ring:${ticket}:${l.waiter}:${l.blocker}`, body: { error: `${l.waiter} not linked to wait on ${l.blocker} for the fix ${fix}: ${ringText(ring)}` } });
      return null;
    }
    await tracker.block?.(l.blocker, l.waiter);
    db.upsertTicket({ id: l.waiter, source: cur.source, blockers: [...(cur.blockers ?? []), l.blocker] });
  }
  const whole = l.waiter === ticket ? '' : ` ${fix} sits under another outcome, so the whole outcome ${l.waiter} waits on ${l.blocker}.`;
  db.addEntry({ ticket, kind: 'note', key: `waits-fix:${run}:${sid}:${fix}`, body: { text: `Waits for ${fix}.${whole} The step broke on a fault in the engine, not in this work. Cause: ${found.cause}` } });
  return fix;
}
