// A build's findings never close with it (live, 2026-12-20: a design review ended Done with "Gate: FAIL", three findings marked the
// owner's call, and none was asked or filed). Each finding that needs the owner becomes one question of its own, on a gate ticket
// beside the build, on the build's line; each other finding becomes a build ticket there. The finding key keeps both to one each: a
// second run, or the outcome review that finds them unasked in a child's report, asks and files nothing again.
import { fileChild } from './child.mjs';
import { raise, ruling, titleBody } from './questions.mjs';
import { findingsOf, labelOf, plainOf } from './picks.mjs';
import { isRef } from './pictures.mjs';

export const FIX_IT = 'Fix it', KEEP = 'Keep it as it is';
const ASKED = 'build-finding:', MADE = 'finding-of:'; // the owner's question record; the filed ticket's (entry keys are unique)
// A report that says its gate failed ("Gate: FAIL", "Gate FAIL").
export const gateFailed = out => /\bgate:?\s*fail\b/i.test(typeof out?.result === 'string' ? out.result : '');
// A finding the build left to the owner: it says so (`needsOwner`), or its words name it his call, rule, pick or look.
const HIS = /\b(?:your|the owner'?s?|his) (?:call|rule|pick|choice|decision|look)\b|\bneeds? (?:your|the owner)\b/i;
export const needsOwner = f => f?.needsOwner === true || (f?.needsOwner !== false && HIS.test([f?.title, f?.text, f?.detail].filter(Boolean).join(' ')));

const holderOf = (db, ticket) => (ticket.parent && db.ticket(ticket.parent) ? ticket.parent : ticket.id);
const lineOf = ticket => [ticket.line].flat().find(x => Number.isInteger(x) && x >= 1) ?? null;
const doneOf = f => (f.done?.length ? f.done : [`${labelOf(f)}: done`]);

// Ask or file each finding of `ticket`'s build once. found: findings as src/picks.mjs findingsOf reads them, pictures kept
// (src/pictures.mjs pictured). Returns { asked: [gate ids], filed: [ticket ids] }. A post that fails throws: the build does not close.
export async function askBuildFindings(db, adapters, rules, ticket, found) {
  const holder = holderOf(db, ticket), line = lineOf(ticket), asked = [], filed = [];
  for (const f of found) {
    const key = `${ASKED}${ticket.id}:${f.key}`, made = `${MADE}${ticket.id}:${f.key}`, label = labelOf(f);
    if (!needsOwner(f)) {
      filed.push(await fileChild(db, adapters, holder, { key: made, title: label, line, repo: f.repo ?? ticket.repo ?? null,
        body: `${f.text}\n\nFound by ${ticket.id}.\n\n## Done when\n${doneOf(f).map(d => `- ${d}`).join('\n')}` }));
      continue;
    }
    const gate = await fileChild(db, adapters, holder, { key: made, title: `Your call: ${label}`.slice(0, 200), kind: 'gate', line, body: `${f.text}\n\nFound by ${ticket.id}.` });
    if (!db.entries(gate, 'question').length) {
      const plain = plainOf(f, label) || label;
      await raise(db, gate, { ...titleBody(`${label}: fix it, or keep it as it is?`, 'Fix this finding of the build, or keep it as it is?', plain), quoted: true, class: 'owner',
        suggestion: f.suggestion && [FIX_IT, KEEP].includes(f.suggestion) ? f.suggestion : FIX_IT, evidence: [`${ticket.id}: ${f.text}`],
        ...(f.picture ? { attachments: [f.picture] } : {}),
        choices: [{ label: FIX_IT, description: `One build ticket is filed under ${holder} to fix it.`, ...(isRef(f.image) ? { image: f.image } : {}) },
          { label: KEEP, description: 'Nothing is filed. It stays as it is now.' }] }, adapters, rules);
    }
    db.addEntry({ ticket: ticket.id, kind: 'buildask', key, body: { text: `Asked the owner about "${label}" on ${gate}.`, ask: gate, holder, line, finding: f } });
    asked.push(gate);
  }
  return { asked, filed };
}

// The findings a finished build left unasked: those of its last done run's agent output when its report says Gate FAIL and a
// finding has no record of being asked or filed. The outcome review reads them (src/steps.mjs outcome.children).
export function unaskedFindings(db, id) {
  const run = db.runsOf(id).filter(r => r.state === 'done').at(-1);
  const out = run && db.runSteps(run.id).map(s => s.output).find(o => o && typeof o === 'object' && Array.isArray(o.findings));
  if (!out || !gateFailed(out)) return [];
  return findingsOf(out).filter(f => !db.entrySeq(`${ASKED}${id}:${f.key}`) && !db.entrySeq(`${MADE}${id}:${f.key}`));
}

// The owner's answers on build findings: Fix it files one build ticket on the build's line, Keep it as it is files nothing; the gate
// closes. Returns null when no answer waits (the tick goes on without a wait, like src/watch.mjs answerFindings), else the filing.
export function answerBuildFindings(db, adapters) {
  const owed = [];
  for (const e of db.keyed(ASKED)) {
    const { ask } = e.body ?? {};
    if (!ask || db.entrySeq(`done:${e.key}`)) continue;
    const r = ruling(db, ask, db.entries(ask, 'question').at(-1), [FIX_IT]);
    if (r) owed.push([e, r]);
  }
  return owed.length ? fileAnswers(db, adapters, owed) : null;
}

async function fileAnswers(db, adapters, owed) {
  for (const [e, r] of owed) {
    const { ask, holder, line, finding: f } = e.body;
    if (r.go || r.words) {
      await fileChild(db, adapters, holder, { key: `fix:${e.key}`, title: labelOf(f), line, repo: f.repo ?? db.ticket(e.ticket)?.repo ?? null,
        body: `${f.text}${r.words ? `\n\nThe owner said: ${r.words}` : ''}\n\nFound by ${e.ticket}; the owner picked ${r.choice ?? 'it'} on ${ask}.\n\n## Done when\n${doneOf(f).map(d => `- ${d}`).join('\n')}` });
    }
    db.tx(() => { db.setIntent(ask, 'closed', adapters.tracker?.name); db.addEntry({ ticket: e.ticket, kind: 'note', key: `done:${e.key}`, body: { text: `The owner answered ${r.choice ?? 'in words'} on ${ask}.` } }); });
  }
}

// The outcome review's share: each child of the outcome whose report says Gate FAIL and left findings unasked has them asked or
// filed now, the same way its build would. Returns the count asked and filed.
export async function askChildFindings(db, adapters, rules, outcome) {
  let n = 0;
  for (const c of db.children(outcome)) {
    const found = c.kind === 'gate' ? [] : unaskedFindings(db, c.id);
    if (!found.length) continue;
    const { asked, filed } = await askBuildFindings(db, adapters, rules, c, found);
    n += asked.length + filed.length;
  }
  return n;
}
