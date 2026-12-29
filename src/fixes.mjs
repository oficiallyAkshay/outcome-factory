// One fix index and one fix writer. Every fix ticket the engine files by itself is built here, one way, from an entry of FIXES:
//  - the index: one entry for each known fix kind, with its trigger (what files it), its text (title and body), the ticket it is filed
//    under, the line it serves, the causes it fixes and the key of one filing. A new fix kind is a new entry, not new code.
//  - the writer (writeFix): an open fix ticket filed for one of the same causes is reused in place of a copy; else one ticket is filed
//    through the ticket door (src/child.mjs fileChild), and each cause names it from then on.
//  - one cause, one ticket (coveredBy, linkLine): a proof miss and an outcome review compare a new fix with every open build ticket of
//    the whole outcome, not only of its own Done-when line. One that already covers the cause takes the line, and nothing new is filed.
// Not here: a revert, the owner's approved picks, and a runbook's own filing step (src/workflows.mjs).
import { fileChild, repoKeyOf } from './child.mjs';
import { wordsOf, nearWords } from './instructions.mjs';
import { OWED_INTENT, withKey } from './stage.mjs';
import { ended as done, awaitsVersion } from './board-facts.mjs';
import { lockOf } from './proof-typed.mjs';
import { sameFault, evidenceLines, untypedRecord } from './fault-record.mjs';
import { scrub } from './secrets.mjs';
import { DAY, clock } from './time.mjs';

const lineId = l => l.key ?? `#${l.line}`;
// A fix ticket that ended, unless the engine opened it again and the tracker has not taken that yet.
export const fixEnded = (db, id) => done(db.ticket(id)) && db.kv(`${OWED_INTENT}${id}`) !== 'open';

// The fix index. Each entry reads the facts its trigger gives:
//  trigger: what files it. under(f): the ticket it is filed under. line(f): the Done-when line of that ticket it serves, or null.
//  causes(f): what it fixes; an open fix ticket of one of them is reused. key(f): one filing, so the same finding files nothing twice.
//  title(f), body(f): its text. repo(f): its repository, or null to take the one fileChild finds.
// The line a fix filed with the cause unknown adds to its Done when: the error gets its own code (src/fault-codes.json).
export const UNKNOWN_DONE = 'The error behind this ticket has its own cause code in src/fault-codes.json, with a test that raises it.';

// The typed record a fault fix ticket is built from: refused, never filed, when it is missing or lacks a cause code, step and last
// run, place or reason for none, or (a failed check) the check name and log lines.
export function faultRecord(f) {
  if (!f.record) throw Object.assign(new Error(`no fault record for ${f.ticket} step ${f.sid}: a fix ticket is never filed without one`), { noRecord: true });
  if (untypedRecord(f.record)) throw Object.assign(new Error(`the fault record for ${f.ticket} step ${f.sid} lacks a cause code, step, last run, place or reason for none, or check name and log lines: a fix ticket is never filed from it`), { noRecord: true });
  return f.record;
}
// The engine's own repository: the config's `filing.alarms.repo`, else the one repository whose GitHub name is `outcome-factory`.
export const engineRepo = (adapters, into) => into?.repo ?? repoKeyOf('outcome-factory', adapters?.repoInfo) ?? null;
// The repository of the tickets of the outcome that serve a line (the work that made a proof's source), when they all name one.
function lineRepo(db, outcome, line) {
  const set = new Set(db.children(outcome).filter(t => t.repo && [t.line].flat().includes(line)).map(t => t.repo));
  return set.size === 1 ? [...set][0] : null;
}

// The open fix of the same fault under this outcome, or a done one the running engine does not hold yet (its cause is fixed on main), or null. A fix found gets the new evidence as one comment, at most once a day.
async function joinFault(db, adapters, f) {
  const now = faultRecord(f);
  let id = null;
  for (const r of db.keyed('fault:')) {
    const fix = r.kind === 'fault' && r.body?.fix;
    if (!fix || fix === id || !sameFault(r.body, now)) continue;
    const t = db.ticket(fix);
    if (t && t.parent === f.under && (!fixEnded(db, fix) || awaitsVersion(db, t))) { id = fix; break; }
  }
  if (!id) return null;
  const last = Number(db.kv(`faultnote:${id}`) ?? 0);
  if (adapters.tracker?.comment && db.now() - last >= DAY) {
    db.kv(`faultnote:${id}`, String(db.now()));
    try { await adapters.tracker.comment(id, scrub(['The same fault again.', evidenceLines(now).join('\n'), `Error: ${String(f.error ?? '').slice(0, 1000)}`].join('\n\n')), `faultjoin:${id}:${Math.floor(db.now() / DAY)}`); } catch { /* the join stands without the comment */ }
  }
  return id;
}

// An alarm fix ticket's title, either form: a plain fix, or the redesign filed after two finished fixes. Group 1 is the cause.
const ALARM_FIX = 'Fix the recurring alarm', ALARM_REDESIGN = 'Redesign at the cause of the recurring alarm';
export const FIX_TITLE = new RegExp(`^(?:${ALARM_FIX}|${ALARM_REDESIGN}) (\\S+)(?: \\[[^\\]]+\\])?$`);

export const FIXES = {
  // A breaking step diagnosed as an engine cause (src/diagnose.mjs). Filed under the outcome of the ticket that broke, on that ticket's
  // own line, so the ticket waits on it inside its own outcome. The config's `filing.alarms` outcome is only the fallback, for a ticket
  // under no open outcome. The causes are per outcome: a second outcome with the same fault files a fix of its own.
  engine: {
    trigger: 'a breaking step whose run record shows a fault in the engine or a runbook',
    under: f => f.under,
    line: f => f.line ?? null,
    // An open fix of the same fault in this outcome is joined (`join`), found by the typed record (sameFault), never by the message text.
    causes: () => [],
    join: joinFault,
    key: f => `diagnose:${f.ticket}:${f.run}:${f.sid}:${f.found.kind}${f.again ? `:again${f.again}` : ''}`, // a returned fault of the same run is a new filing
    repo: f => f.into?.repo ?? null,
    title: f => `Fix the engine fault that stopped ${f.ticket}: ${f.found.kind}`,
    body: f => scrub([`The engine diagnosed a breaking step of ${f.ticket} (run ${f.run}, step ${f.sid}) from its run record.`,
      `Cause: ${f.found.cause}`, evidenceLines(faultRecord(f)).join('\n'), `Error: ${String(f.error ?? '').slice(0, 1000)}`,
      `${f.ticket} waits on this ticket and runs again once it is done.`,
      `Done when:\n- A test replays this run record, and the run ends without this fault and without a question to the owner.${f.found.kind === 'unknown' ? `\n- ${UNKNOWN_DONE}` : ''}`].join('\n\n')),
  },
  // An agent that ended failed on every try (src/runner.mjs unknownFault): one fix ticket for the ticket and its step, under the outcome and
  // line of the ticket. The cause is the ticket and the step, so a stop between filing and linking reuses the same ticket on the next pass.
  unfinished: {
    trigger: 'a step whose agent ended failed on every try',
    under: f => f.under,
    line: f => f.line ?? null,
    causes: f => [`unfinished:${f.ticket}:${f.sid}`.slice(0, 400)],
    key: f => `diagnose:${f.ticket}:${f.run}:${f.sid}:unfinished${f.again ? `:again${f.again}` : ''}`,
    // The repository of the ticket that stopped, so its next run finds the files; the engine's own only when that ticket names none.
    repo: f => f.repo ?? f.into?.repo ?? null,
    title: f => `Unblock ${f.ticket}: its step could not finish`,
    body: f => [`The agent could not finish a step of ${f.ticket} (run ${f.run}, step ${f.sid}) on any of its tries.`,
      evidenceLines(faultRecord(f)).join('\n'),
      `Reason: ${String(f.failed?.reason ?? f.error ?? 'none given').slice(0, 1000)}`, `What it tried: ${String(f.failed?.tried ?? 'it did not say').slice(0, 1000)}`, `What it suggested: ${String(f.failed?.suggestion ?? 'nothing').slice(0, 1000)}`,
      `${f.ticket} waits on this ticket and runs again once it is done.`,
      'Done when:\n- The step of the ticket above can finish, and a test shows the cause is gone.'].join('\n\n'),
  },
  // A red proof whose why step found work missing or broke (src/proof-why.mjs): one build ticket under its line, its text the
  // session's. One open at a time for a line: an open one is reused.
  proof: {
    trigger: 'a red proof whose proof check found work missing or broke',
    under: f => f.outcome,
    line: f => f.l.line,
    // A gap the open fixes leave is its own cause, so the earlier open fix of the line does not take it (src/proof-why.mjs fileWork).
    causes: f => [`proofwhy:open:${f.outcome}:${lineId(f.l)}${f.gap ? `:gap:${f.gap}` : ''}`],
    key: f => `proofwhy:${f.outcome}:${lineId(f.l)}:${f.run}`,
    repo: f => f.repo ?? null,
    title: f => f.title,
    // A red read after a merge names the last change under the line (src/proof-why.mjs lastMerged), the likely cause, with the
    // facts its stored merge holds and nothing more.
    body: f => [f.body, f.merged?.ticket && Number.isInteger(f.merged.number)
      ? `The last change under this line was ${f.merged.ticket} (pull request ${f.merged.repo ? `${f.merged.repo} ` : ''}#${f.merged.number}), merged ${Number.isFinite(Date.parse(f.merged.at)) ? clock(Date.parse(f.merged.at), { day: true }) : f.merged.at}. This failure may come from it.`
      : ''].filter(Boolean).join('\n\n'),
  },
  // A proof code cannot read, six times in a row for one cause or for a day on a daily proof, once every ticket under its line is
  // closed (src/proof-unread.mjs): one open ticket for the cause and the machine. The cause
  // no-selector is one for the whole board: one open ticket lists every outcome and line it covers, and it is the engine's own work (a
  // proof setting is engine data), so it goes to the engine repository. Any other cause goes to the repository of the lines' tickets when
  // they name one, else to the engine's.
  unread: {
    trigger: 'a proof code could not read, 6 times in a row for the same reason code (or for a day on a daily proof), with every ticket under its line closed',
    under: f => f.outcome,
    line: f => f.l.line,
    causes: f => [f.board ? `proofunread:open:board:${f.cause}` : `proofunread:open:${f.outcome}:${f.machine}:${f.cause}${f.redesign ? ':redesign' : ''}`],
    key: f => f.board ? `proofunread:board:${f.cause}:${f.run}` : `proofunread:${f.outcome}:${f.machine}:${f.cause}:${f.run}`,
    repo: (f, a, db) => (f.board ? null : lineRepo(db, f.outcome, f.l.line)) ?? engineRepo(a, f.into),
    title: f => f.board ? 'Fix: proofs with no selector code can run are converted' : `${f.redesign ? 'Redesign at the cause' : 'Fix'}: ${f.l.text}: its source cannot be read on ${f.machine}`,
    body: f => f.board ? ['Code could not read these proofs, many times in a row each, because the proof has no selector code can run. The proof setting is engine data, so only the engine can change it.',
      'Lines covered (a later line joins this ticket as a comment):', ...f.covers.map(c => `- ${c.outcome} line ${c.line}: ${c.text}`), `Reason of the first: ${f.reason}.`, '',
      'Done when:', '- Each line listed has a typed proof with a selector code can run, or a reason that says why it stays without one.'].join('\n')
      : scrub([`The proof of line ${f.l.line} ("${f.l.text}") could not be read ${f.n ?? 'many'} times in a row for one cause (${f.cause}) on ${f.machine}, with every ticket under the line closed: ${f.reason}.`,
      ...(f.source ? [`What the proof reads: ${f.source}. The newest error: ${String(f.reason).slice(0, 500)}.`,
        'The source itself can be wrong or moved. When it is, the result gives the corrected source (the full address or command and what it selects), and the engine reads it once to prove it. A change with no new read of the source is not a fix.'] : []),
      ...(f.redesign ? [`Earlier fixes finished and the source still cannot be read for this cause: ${(f.earlier ?? []).map(x => x.id).join(', ')}. No third plain fix is filed. Find what each one missed, and redesign at the cause.`] : []),
      f.machineCause ? `The cause is in the machine ${f.machine}, not in a repository: a checkout that is behind or dirty, a script in no branch, or a source read on another machine.` : 'Find why the source cannot be read and fix that.',
      'The proof is read again after a longer wait each time, up to a day, and at once when the cause clears.', '', 'Done when:', `- The proof check of line ${f.l.line} reads its source again on ${f.machine}.`].join('\n')),
  },
  // An alarm that keeps coming back (src/alarm-fix.mjs): one ticket for each cause, whatever the tickets and repositories it was raised
  // on. Filed under the nearest open outcome of the first alarm's ticket, else under `filing.alarms.under`.
  alarm: {
    trigger: 'an alarm cause raised 3 times, recovered 3 times in 24 hours, or standing for 1 hour',
    under: f => f.under,
    line: f => f.line ?? null,
    causes: f => [`alarm:${f.cause}`.slice(0, 400)],
    key: f => `alarm:${f.cause}:${f.prior ?? 'new'}`.slice(0, 400),
    repo: (f, a) => engineRepo(a, f.into),
    title: f => `${(f.priors?.length ?? 0) >= 2 ? ALARM_REDESIGN : ALARM_FIX} ${f.cause}`,
    body: f => [`The engine alarm cause ${f.cause} keeps coming back: ${f.why}.`,
      `Keys: ${f.keys.join(', ')}`, ...f.texts.map(x => `Text: ${x}`),
      `Raised ${f.raises} times, recovered ${f.recoveries} times in 24 hours; first at ${clock(f.first, { day: true })}, last at ${clock(f.last, { day: true })}.`,
      (f.priors?.length ?? 0) >= 2 ? `Two fixes are done (${f.priors.join(', ')}) and the cause still returns, so a third patch of the symptom is not filed. Redesign at the cause.` : null,
      f.prior ? `The earlier fix ${f.prior} is done and the engine has restarted since, yet the cause is raised again. Find what that fix missed.` : null,
      'Find why this alarm keeps firing and fix that cause.',
      `The engine files no other ticket for ${f.cause} while this one is open; an alarm raised on this ticket joins it.`].filter(Boolean).join('\n\n'),
  },
};

// File the fix of `kind` for these facts, or reuse the open fix ticket of one of its causes. Returns { id, reused, cause }: cause is
// the cause whose open ticket was reused, else null.
export async function writeFix(db, adapters, kind, facts, index = FIXES) {
  const e = index[kind];
  if (!e) throw new Error(`the fix index has no kind ${kind}`);
  const causes = e.causes(facts);
  const joined = await e.join?.(db, adapters, facts);
  if (joined) return { id: joined, reused: true, cause: null };
  for (const cause of causes) {
    const id = db.kv(cause);
    if (id && !fixEnded(db, id)) return { id, reused: true, cause };
  }
  const repo = e.repo?.(facts, adapters, db) ?? null;
  const id = await fileChild(db, adapters, e.under(facts), { key: e.key(facts), title: String(e.title(facts)).slice(0, 200), body: e.body(facts),
    job: adapters.tracker?.defaultJob ?? 'build', line: e.line(facts) ?? null, ...(repo ? { repo } : {}) });
  db.tx(() => { for (const cause of causes) db.kv(cause, id); });
  if (e.join) db.kv(`faultnote:${id}`, String(db.now())); // the filing is the day's first word: a join the same day adds no comment
  return { id, reused: false, cause: null };
}

// ---- One cause, one ticket -----------------------------------------------------------------------------------------------
// Two Done-when lines can miss for one cause. The fix of the second line is then a near-copy of the open fix of the first, filed
// under another line (seen 2026-12-22: two such pairs were filed and all four built).
// The words of a title that say what it is about: no line key, no small word; a number always counts.
export const titleWords = title => wordsOf(withKey(title, null));
// At least NEAR of the words of two titles together is in both, and each has at least MIN_WORDS: one is a near-copy of the other (src/instructions.mjs).
export const nearCopy = (a, b) => nearWords(titleWords(a), titleWords(b));

// The open build tickets of the whole outcome, at any depth: { id, title, repo, lines }. lines: the Done-when lines of `outcome` each
// serves (its own, or those of the child of the outcome it sits under).
export function openIn(db, outcome) {
  const out = [], walk = (id, lines, seen) => {
    for (const t of db.children(id)) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      const on = lines ?? [t.line].flat().filter(n => n != null);
      if (lockOf([{ ...t, line: 0 }], 0).locked) out.push({ id: t.id, title: t.title ?? '', repo: t.repo ?? null, lines: on });
      walk(t.id, on, seen);
    }
  };
  walk(outcome, null, new Set([outcome]));
  return out;
}

// The open build ticket of the outcome that already covers the cause of a new fix, or null. The session's own word comes first
// (`covered`: the id of an open ticket of the outcome; any other id is not taken), then a near-copy by title. A ticket of another
// repository is other work.
export function coveredBy(db, outcome, { title, covered = null, repo = null } = {}) {
  const open = openIn(db, outcome);
  const named = typeof covered === 'string' ? open.find(t => t.id.toUpperCase() === covered.trim().toUpperCase()) : null;
  return (named ?? open.find(t => !(repo && t.repo && t.repo !== repo) && nearCopy(t.title, title)))?.id ?? null;
}

// Link Done-when line `line` of `outcome` to open ticket `id`: the ticket serves the line too, so the line waits for it. A ticket
// deeper in the outcome links through the child of the outcome it sits under. Returns the ticket that took the line, or null.
export function linkLine(db, outcome, id, line) {
  let t = db.ticket(id);
  for (let n = 0; t && t.parent !== outcome && n++ < 50;) t = t.parent ? db.ticket(t.parent) : null;
  if (!t) return null;
  const lines = [t.line].flat().filter(n => n != null);
  if (!lines.includes(line)) db.setLine(t.id, [...lines, line]);
  return t.id;
}
