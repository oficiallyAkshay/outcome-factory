// One fix index and one fix writer. Every fix ticket the engine files by itself is built here, one way, from an entry of FIXES:
//  - the index: one entry for each known fix kind, with its trigger (what files it), its text (title and body), the ticket it is filed
//    under, the line it serves, the causes it fixes and the key of one filing. A new fix kind is a new entry, not new code.
//  - the writer (writeFix): an open fix ticket filed for one of the same causes is reused in place of a copy; else one ticket is filed
//    through the ticket door (src/child.mjs fileChild), and each cause names it from then on.
// Not here: the watcher's Fix-or-skip question, a revert, the owner's approved picks, and a runbook's own filing step (src/workflows.mjs).
import { fileChild } from './child.mjs';
import { OWED_INTENT } from './stage.mjs';
import { ended as done } from './board-facts.mjs';

const lineId = l => l.key ?? `#${l.line}`;
// A fix ticket that ended, unless the engine opened it again and the tracker has not taken that yet.
export const fixEnded = (db, id) => done(db.ticket(id)) && db.kv(`${OWED_INTENT}${id}`) !== 'open';
// A ticket's text with the raw reports under it.
export const rawBelow = (text, reports) => [text, '', 'Raw reports:', ...reports.map(x => `- ${x}`)].join('\n');

// The fix index. Each entry reads the facts its trigger gives:
//  trigger: what files it. under(f): the ticket it is filed under. line(f): the Done-when line of that ticket it serves, or null.
//  causes(f): what it fixes; an open fix ticket of one of them is reused. key(f): one filing, so the same finding files nothing twice.
//  title(f), body(f): its text. repo(f): its repository, or null to take the one fileChild finds.
export const FIXES = {
  // A breaking step diagnosed as an engine cause (src/diagnose.mjs). Filed under the outcome of the ticket that broke, on that ticket's
  // own line, so the ticket waits on it inside its own outcome. The config's `filing.alarms` outcome is only the fallback, for a ticket
  // under no open outcome. The causes are per outcome: a second outcome with the same fault files a fix of its own.
  engine: {
    trigger: 'a breaking step whose run record shows a fault in the engine or a runbook',
    under: f => f.under,
    line: f => f.line ?? null,
    causes: f => [`diagnose:${f.under}:${f.found.kind}:${f.fault}`.slice(0, 400)],
    key: f => `diagnose:${f.ticket}:${f.run}:${f.sid}:${f.found.kind}`,
    repo: f => f.into?.repo ?? null,
    title: f => `Fix the engine fault that stopped ${f.ticket}: ${f.found.kind}`,
    body: f => [`The engine diagnosed a breaking step of ${f.ticket} (run ${f.run}, step ${f.sid}) from its run record.`,
      `Cause: ${f.found.cause}`, `Error: ${String(f.error ?? '').slice(0, 1000)}`,
      `${f.ticket} waits on this ticket and runs again once it is done.`,
      'Done when:\n- A test replays this run record, and the run ends without this fault and without a question to the owner.'].join('\n\n'),
  },
  // A red proof whose why step found work missing or broke (src/proof-why.mjs): one build ticket under its line, its text the
  // session's. One open at a time for a line: an open one is reused.
  proof: {
    trigger: 'a red proof whose proof check found work missing or broke',
    under: f => f.outcome,
    line: f => f.l.line,
    causes: f => [`proofwhy:open:${f.outcome}:${lineId(f.l)}`],
    key: f => `proofwhy:${f.outcome}:${lineId(f.l)}:${f.run}`,
    title: f => f.title,
    body: f => f.body,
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
