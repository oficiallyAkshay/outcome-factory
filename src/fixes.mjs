// One fix index and one fix writer. Every fix ticket the engine files by itself is built here, one way, from an entry of FIXES:
//  - the index: one entry for each known fix kind, with its trigger (what files it), its text (title and body), the ticket it is filed
//    under, the line it serves, the causes it fixes and the key of one filing. A new fix kind is a new entry, not new code.
//  - the writer (writeFix): an open fix ticket filed for one of the same causes is reused in place of a copy; else one ticket is filed
//    through the ticket door (src/child.mjs fileChild), and each cause names it from then on.
// Not here: the watcher's Fix-or-skip question, a revert, the owner's approved picks, and a runbook's own filing step (src/workflows.mjs).
import { fileChild } from './child.mjs';
import { OWED_INTENT } from './stage.mjs';
import { lastLook, lookMethod } from './proof-look.mjs';

const lineId = l => l.key ?? `#${l.line}`;
const at = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const done = t => !t || ['closed', 'cancelled'].includes(t.intent) || ['done', 'stopped'].includes(t.stage);
// A fix ticket that ended, unless the engine opened it again and the tracker has not taken that yet.
export const fixEnded = (db, id) => done(db.ticket(id)) && db.kv(`${OWED_INTENT}${id}`) !== 'open';
// A ticket's text with the raw reports under it.
export const rawBelow = (text, reports) => [text, '', 'Raw reports:', ...reports.map(x => `- ${x}`)].join('\n');

// The engine's side of a late proof line, one bullet each: its last proof look, its method note, the outcome's last review run, and
// the open owner question.
export function engineRecord(db, outcome, l) {
  const look = lastLook(db, outcome, l), method = lookMethod(db, outcome, l), q = db.openQuestion(outcome), run = db.runsOf(outcome).at(-1);
  const broke = run && db.runSteps(run.id).filter(x => x.output?.failure?.error || x.state === 'failed').at(-1);
  return [`- Line ${l.line}, last proof look: ${look ? `${at(look.at)}, ${look.result}${look.refusals?.length ? `; its answer was refused ${look.refusals.length} time(s): ${look.refusals.join('; ')}` : ''}` : 'none yet'}.`,
    `- Line ${l.line}, method note: ${method ?? 'none yet'}.`,
    `- The last review of ${outcome}: ${run ? `${run.id} is ${run.state}${broke ? `; step ${broke.id}: ${String(broke.output?.failure?.error ?? broke.state).slice(0, 300)}` : ''}` : 'none'}.`,
    `- Open owner question on ${outcome}: ${q ? `"${String(q.body?.text ?? '').slice(0, 200)}" (round ${q.round})` : 'none'}.`];
}

// The fix index. Each entry reads the facts its trigger gives:
//  trigger: what files it. under(f): the ticket it is filed under. line(f): the Done-when line of that ticket it serves, or null.
//  causes(f): what it fixes; an open fix ticket of one of them is reused. key(f): one filing, so the same finding files nothing twice.
//  title(f), body(f): its text. repo(f): its repository, or null to take the one fileChild finds.
export const FIXES = {
  // A breaking step diagnosed as an engine cause (src/diagnose.mjs). Filed under the config's `filing.alarms` outcome.
  engine: {
    trigger: 'a breaking step whose run record shows a fault in the engine or a runbook',
    under: f => f.into.under,
    line: () => null,
    causes: f => [`diagnose:${f.found.kind}:${f.fault}`.slice(0, 400)],
    key: f => `diagnose:${f.ticket}:${f.run}:${f.sid}:${f.found.kind}`,
    repo: f => f.into.repo ?? null,
    title: f => `Fix the engine fault that stopped ${f.ticket}: ${f.found.kind}`,
    body: f => [`The engine diagnosed a breaking step of ${f.ticket} (run ${f.run}, step ${f.sid}) from its run record.`,
      `Cause: ${f.found.cause}`, `Error: ${String(f.error ?? '').slice(0, 1000)}`,
      `${f.ticket} waits on this ticket and runs again once it is done.`,
      'Done when:\n- A test replays this run record, and the run ends without this fault and without a question to the owner.'].join('\n\n'),
  },
  // A proof line whose reading failed its target (src/proof-watch.mjs). One for each failed reading.
  proof: {
    trigger: 'a proof line whose reading failed its target',
    under: f => f.outcome,
    line: f => f.l.line,
    causes: f => [`prooffix:${f.outcome}:${lineId(f.l)}:${f.last}`],
    key: f => `prooffix:${f.outcome}:${lineId(f.l)}:${f.last}`,
    title: f => `Fix: ${f.l.text}`,
    body: f => {
      const p = f.l.proof;
      return [`The proof of line ${f.l.line} ("${f.l.text}") failed: ${f.reason}.`,
        `Proof: ${p.kind} ${p.comparison} ${p.number}${p.unit ? ` ${p.unit}` : ''}; ${p.window ? `${p.window.count} ${p.window.unit}s; ` : ''}${p.source}.`,
        'Find why the reading missed its target and fix that. The count of the line starts again from the next reading.'].join('\n');
    },
  },
  // Late proof lines of one source with no reading (src/proof-watch.mjs): the heal ticket. Its causes are the source and the fault the
  // last proof looks failed on, so another outcome's late line joins it only on the same source or the same failing look.
  'proof-source': {
    trigger: 'late proof lines of one source that brought no reading',
    under: f => f.outcome,
    line: f => f.group[0].l.line,
    causes: f => f.causes,
    key: f => `proofgapfix:${f.outcome}:${f.source}:${f.gap}`,
    title: f => `Fix: no reading from ${f.source}`,
    body: f => [`No reading came from ${f.source}, so ${f.lines}:`,
      ...f.group.map(g => `- Line ${g.l.line} ("${g.l.text}"): ${g.s.reason}.`),
      '', 'Find why no reading came and fix that. Check both sides:',
      `- The source: read ${f.source} the way the line's method note says, and see whether it gives a reading.`,
      '- The engine: its own record of each line, below. A look that failed, refused answers, or a run held by an open question can stop the reading while the source is healthy.',
      ...f.group.flatMap(g => engineRecord(f.db, f.outcome, g.l)),
      '', 'This ticket closes only when the engine stores a reading after it ends: if it ends and the next look still brings no reading, it opens again.',
      'Late lines of other outcomes join it only when they read the same source, or their proof looks fail the same way.'].join('\n'),
  },
  // The owner's Fix it on a watch's finding question (src/watch.mjs). One for each finding while its fix is open.
  watcher: {
    trigger: 'the owner answered Fix it on a watch\'s finding question',
    under: f => f.outcome,
    line: () => null,
    causes: f => f.fingerprints.map(fp => `watchfix:${f.watcher}:${fp}`),
    key: f => `fix:${f.ask}`,
    title: f => `Fix: ${f.name}`,
    body: f => rawBelow([...f.lines, f.words ? `The owner wrote: ${f.words}` : null, `Found by the watch of ${f.watcher}.`].filter(Boolean).join('\n'), f.reports),
  },
};

// File the fix of `kind` for these facts, or reuse the open fix ticket of one of its causes. Returns { id, reused, cause }: cause is
// the cause whose open ticket was reused, else null.
export async function writeFix(db, adapters, kind, facts, index = FIXES) {
  const e = index[kind];
  if (!e) throw new Error(`the fix index has no kind ${kind}`);
  const causes = e.causes(facts);
  for (const cause of causes) {
    const id = db.kv(cause);
    if (id && !fixEnded(db, id)) return { id, reused: true, cause };
  }
  const repo = e.repo?.(facts) ?? null;
  const id = await fileChild(db, adapters, e.under(facts), { key: e.key(facts), title: String(e.title(facts)).slice(0, 200), body: e.body(facts),
    job: adapters.tracker?.defaultJob ?? 'build', line: e.line(facts) ?? null, ...(repo ? { repo } : {}) });
  db.tx(() => { for (const cause of causes) db.kv(cause, id); });
  return { id, reused: false, cause: null };
}
