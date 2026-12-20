// A breaking step is diagnosed from its own run record before the owner is asked "Try again, or drop it?" (owner: breaks are
// diagnosed first). The cause decides who acts:
//  - engine: the fault is in the engine or a runbook (a once-only send-back used up by an earlier round of the same run, a RESULT
//    line of the wrong shape after its resends). One fix ticket is filed under the config's `filing.alarms` outcome, and the ticket
//    waits on it. No question.
//  - rebase: the pull request branch cannot be brought up to date because it conflicts. The fix is known: the build is sent back
//    once with the rebase and the cause named. A repeat is an engine cause.
//  - owner: the fault is in one of the owner's classes (money, client data, brand, security, release). The question is posted with
//    the cause named.
// Any other fault (no cause found) asks as before.
import { faultOf } from './stage.mjs';
import { isShapeFault } from '../adapters/agent/result.mjs';

const UPDATE_CONFLICT = /cannot update (?:the )?(?:pr|pull request) branch due to conflicts/i;
const SENT_BACK = /^([a-z][\w-]*):(.+)$/;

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
export function diagnose(db, { ticket, run, sid, error, class: cls, failed, shape }) {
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
  if (UPDATE_CONFLICT.test(text)) return { where: 'rebase', kind: 'update-conflict', cause: `The pull request branch cannot be brought up to date with main because it conflicts: ${text.slice(0, 300)}` };
  return null;
}

const ended = t => !t || ['closed', 'cancelled'].includes(t.intent) || ['done', 'stopped'].includes(t.stage);

// File one engine fix ticket for the cause (or reuse the open one filed for the same cause) and make the ticket wait on it.
// Returns the fix ticket's id, or null when nothing can be filed (no tracker, or no open `filing.alarms` outcome): the caller asks.
export async function fileFix(db, { ticket, run, sid, error, found }, adapters = {}, rules = {}) {
  const tracker = adapters.tracker, into = rules.filing?.alarms, head = into?.under && db.ticket(into.under);
  if (!tracker?.create || !head || ended(head)) return null;
  const key = `diagnose:${found.kind}:${faultOf(error)}`.slice(0, 400);
  let fix = db.kv(key);
  if (!fix || ended(db.ticket(fix))) {
    const title = `Fix the engine fault that stopped ${ticket}: ${found.kind}`;
    const body = [`The engine diagnosed a breaking step of ${ticket} (run ${run}, step ${sid}) from its run record.`,
      `Cause: ${found.cause}`, `Error: ${String(error ?? '').slice(0, 1000)}`,
      `${ticket} waits on this ticket and runs again once it is done.`,
      'Done when:\n- A test replays this run record, and the run ends without this fault and without a question to the owner.'].join('\n\n');
    const { refused: _r, unmapped: _u, stage: _s, ...made } = await tracker.create({ title, body, parent: into.under, ...(into.repo ? { repo: into.repo } : {}), job: tracker.defaultJob ?? 'build', key });
    db.tx(() => {
      if (!db.ticket(made.id)) db.upsertTicket({ title, body, parent: into.under, blockers: [], job: tracker.defaultJob ?? 'build', ...made, source: tracker.name ?? made.source ?? 'local' });
      db.kv(key, made.id);
    });
    fix = made.id;
  }
  await tracker.block?.(fix, ticket);
  const cur = db.ticket(ticket);
  db.upsertTicket({ id: ticket, source: cur.source, blockers: [...new Set([...(cur.blockers ?? []), fix])] });
  db.addEntry({ ticket, kind: 'note', key: `waits-fix:${run}:${sid}:${fix}`, body: { text: `Waits for ${fix}. The step broke on a fault in the engine, not in this work. Cause: ${found.cause}` } });
  return fix;
}
