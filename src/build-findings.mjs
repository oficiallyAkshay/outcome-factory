// A build's findings never close with it (live, 2026-12-20: a design review ended Done with "Gate: FAIL", three findings marked the
// owner's call, and none was asked or filed). Each finding that needs the owner becomes one question of its own, on a gate ticket
// beside the build, on the build's line; each other finding becomes a build ticket there. The finding key keeps both to one each: a
// second run, or the outcome review that finds them unasked in a child's report, asks and files nothing again.
import { fileChild } from './child.mjs';
import { raise, ruling, titleBody } from './questions.mjs';
import { findingsOf, labelOf, plainOf, TECH } from './picks.mjs';
import { isRef } from './pictures.mjs';
import { doneWhenDetail } from './stage.mjs';

export const FIX_IT = 'Fix it', KEEP = 'Keep it as it is';
const ASKED = 'build-finding:', MADE = 'finding-of:'; // the owner's question record; the filed ticket's (entry keys are unique)
// A result gives the state of its gate in one field: "gate": "pass" or "gate": "fail". The engine reads that field and nothing in the
// prose. A result with no "gate" field is a run that started before the field existed: it ends as it is.
export const GATE_BACK = 'Your result has "gate": "fail" and gives no "findings" list. Give "findings": one entry for each item that is still open, with "needsOwner": true on each one that is the owner\'s call. Leave out what this run finished: an item that is built, fixed or added is no finding. Send the whole RESULT line again with "gate" and "findings" as fields.';
export const GATE_AGREE = 'Your result has "gate": "fail" and an empty "findings" list. Give one entry in "findings" for each item that fails the gate, or give "gate": "pass" when nothing is open. Send the whole RESULT line again.';
export const FINDINGS_BACK = 'Your result has no "findings" field. Give "findings": one entry for each finding, or "findings": [] when there is none. Send the whole RESULT line again.';
export const gateFailed = out => /^fail(?:ed)?$/i.test(String(out?.gate ?? '').trim());
// A finding the build left to the owner says so in its `needsOwner` field. Its words decide nothing.
export const needsOwner = f => f?.needsOwner === true;
export const NEEDS_BACK = names => `Your result has "gate": "fail" and these findings have no "needsOwner" field: ${names.map(n => `"${n}"`).join('; ')}. Give "needsOwner": true on each finding that is the owner's call and "needsOwner": false on each other one. Send the whole RESULT line again.`;

// An owner's question has four parts (ticket OSS-4193): a title of at most 12 plain words that asks one question, its impact, what he
// decides and why it is his, and two choices with what each changes for him, the recommended one first. No path, code, ticket id or
// run id shows in them: those stay in the evidence. A finding that lacks a part goes back to its run once, with the part named.
const IDS = /\b[A-Z][A-Z0-9]+-\d+\b|#\d+\b/;
const noCode = t => !TECH.test(t) && !IDS.test(t);
const words = t => String(t ?? '').trim().split(/\s+/).filter(Boolean).length;
const impactOf = f => /\b(?:Impact|Result):\s*(\S[^]*)/i.exec(f.plain ?? '')?.[1]?.split(/\b(?:Expected|Fix):/i)[0].trim() ?? '';
export const QUESTION_WORDS = 12;
export function questionFaults(f) {
  const faults = [], q = f.question ?? '';
  if (!q || !q.endsWith('?') || words(q) > QUESTION_WORDS) faults.push(`"question": one question of at most ${QUESTION_WORDS} plain words that ends with "?" and names the result`);
  if (impactOf(f).length < 8) faults.push('"problem": start the impact with "Impact:" and say what goes wrong now, with a real number or the effect he feels');
  if (!f.decides) faults.push('"decides": one sentence on what he decides and why it is his call');
  if (!f.ifFix) faults.push('"ifFix": what picking "Fix it" changes for him');
  if (!f.ifKeep) faults.push('"ifKeep": what picking "Keep it as it is" changes for him');
  if (![FIX_IT, KEEP].includes(f.suggestion)) faults.push(`"suggestion": "${FIX_IT}" or "${KEEP}", your recommendation`);
  const dirty = [['title', f.title], ['question', q], ['problem', f.plain], ['decides', f.decides], ['ifFix', f.ifFix], ['ifKeep', f.ifKeep]].filter(([, t]) => t && !noCode(t)).map(([k]) => k);
  if (dirty.length) faults.push(`${dirty.map(k => `"${k}"`).join(', ')} hold a file path, code, ticket id or run id: put those in "detail" and say it in plain words`);
  return faults;
}
export const QUESTION_BACK = list => `The owner reads each question as four parts: a short question, its impact, what he decides, and two choices with what each changes for him, the recommended one first. These findings lack a part: ${list.map(([f, x]) => `"${f.key}": ${x.join('; ')}`).join(' | ')}. Use short sentences, the active voice and one word for one meaning. Send the whole RESULT line again with the parts as fields of each finding.`;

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
      const sure = !questionFaults(f).length, keep = f.suggestion === KEEP;
      const fix = { label: FIX_IT, description: sure ? f.ifFix : `One build ticket is filed under ${holder} to fix it.`, ...(isRef(f.image) ? { image: f.image } : {}) };
      const stay = { label: KEEP, description: sure ? f.ifKeep : 'Nothing is filed. It stays as it is now.' };
      const asked = sure ? titleBody(f.question, 'Fix this finding, or keep it as it is?', `Impact: ${impactOf(f)}\nYou decide: ${f.decides}`)
        : titleBody(`${label}: fix it, or keep it as it is?`, 'Fix this finding of the build, or keep it as it is?', plain);
      await raise(db, gate, { need: { kind: 'ticket' }, ...asked, quoted: true, class: 'owner',
        suggestion: f.suggestion && [FIX_IT, KEEP].includes(f.suggestion) ? f.suggestion : FIX_IT, evidence: [`${ticket.id}: ${f.text}`],
        ...(f.picture ? { attachments: [f.picture] } : {}),
        choices: keep ? [stay, fix] : [fix, stay] }, adapters, rules);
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

// A build that closes Done while it leaves part of its Done when open puts that part in its `leftOut` list, one entry each (live,
// 2026-12-20: a build closed Done with "not built" parts on no ticket). The engine reads that list and nothing in the prose of
// `result`: the words of a report are for people. An entry is a text, or { part, ticket, plan }: `ticket` names an open ticket that
// already holds the part, `plan` the number (from 1) of the ticket of a review's plan that holds it. A part that is held is no undone part.
const entryOf = x => (typeof x === 'object' && x ? { part: String(x.part ?? x.title ?? x.text ?? ''), ticket: x.ticket, plan: x.plan } : { part: String(x ?? '') });
const listed = out => (Array.isArray(out?.leftOut) ? out.leftOut : out?.leftOut ? [out.leftOut] : []).map(entryOf).map(e => ({ ...e, part: e.part.replace(/\s+/g, ' ').trim() })).filter(e => e.part);
export function undoneParts(out) {
  if (out?.status !== 'done') return [];
  return [...new Set(listed(out).filter(e => !e.ticket && !e.plan).map(e => e.part))];
}

// A result that says in its text that a part of the ticket's own Done when is not done (live, 2026-12-23: "the live load ... is not done;
// a merge never loads a job"; the ticket closed at the merge and the work was lost). The sentences of the result that say so.
const NOT_DONE = /\b(?:is|are|was|were|has|have)(?: not|n't)(?: yet)?(?: been)? (?:done|built|made|loaded|switched|run|finished|completed|checked|confirmed)\b|\bnot (?:yet )?(?:done|built|loaded)\b/i;
export const notDoneParts = out => (out?.status !== 'done' ? [] : [...new Set(String(out?.result ?? '').split(/(?<=[.;!?])\s+/).map(x => x.replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').replace(/[.;]$/, '').trim()).filter(x => NOT_DONE.test(x)))]);

// A review's plan is the one place that files its findings: the engine files nothing from a review's summary (live, 2026-12-22: a
// review's "what is left open" was filed as a build's part left undone, with no repository, before its plan filed the same work).
// The open parts a review lists in `leftOut` (as undoneParts reads them) that no ticket of its plan holds: a ticket holds a part when it names a
// ticket the part names, or shares two of its words (every one, when the part has fewer). A review that asks or waits files nothing.
const leavesOf = node => (node?.children?.length ? node.children.flatMap(leavesOf) : [node]);
export function leftOutParts(r) {
  if (!r || ['ask', 'wait'].includes(r.verdict)) return [];
  const plan = [...(r.verdict === 'more' ? r.tickets ?? [] : []), ...(r.verdict === 'files' ? (r.files ?? []).flatMap(leavesOf) : [])];
  return listed(r).filter(e => !e.ticket && !(Number.isInteger(e.plan) && e.plan >= 1 && e.plan <= plan.length)).map(e => e.part);
}
export const OPEN_BACK = parts => `Your "leftOut" list names these parts as open, and your plan has no ticket for them: ${parts.map(p => `"${p.slice(0, 300)}"`).join('; ')}. The engine files nothing from a review's summary text: your plan is the one place that files its findings. Add a ticket for each part to "tickets" with verdict more, each with its "line" and its "repo" (the repository it changes). A part that is no missing work (it waits on a date, on the owner or on another line, or an open ticket already holds it) is no open part: leave it out of "leftOut", or give it as {"part", "ticket": "<the open ticket that holds it>"}. A part that a ticket of your plan holds is {"part", "plan": <that ticket's number in your plan, from 1>}. Send the whole RESULT line again.`;

// A part left undone that says the same as the ticket's own Done when (or its title) is no new ticket: filed, it is a copy of the
// ticket, and a ticket filed from a part left undone has that part as its Done when, so it would file itself again at each end
// (live, 2026-12-22: three tickets in a row for one long job). It says the same when it shares 60% of its words with one line, and
// two of them (every one, when it has fewer).
// The words of a line, cut to four letters, without the small ones: what ownPart compares.
const SMALL = new Set('this that with from have been will were when each both into them they their there which what also only more still open done left part parts ticket tickets line lines'.split(' '));
const stems = s => new Set((String(s ?? '').toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? []).filter(w => !SMALL.has(w)).map(w => w.slice(0, 4)));
const FILED_TITLE = /^Build what \S+ left undone(?: \([^)]*\))?: /;
export function ownPart(ticket, part) {
  const want = [...stems(part)];
  if (!want.length) return false;
  const lines = [String(ticket?.title ?? '').replace(FILED_TITLE, ''), ...doneWhenDetail(ticket?.body).map(l => l.text)];
  return lines.some(l => { const have = stems(l), n = want.filter(w => have.has(w)).length; return n >= Math.min(2, want.length) && n >= 0.6 * want.length; });
}

const slugOf = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
export const UNDONE_BACK = parts => `Your "leftOut" list names these parts of the Done when as open: ${parts.map(p => `"${p.slice(0, 300)}"`).join('; ')}. Carry on and build them now. If a part cannot be built in this ticket, end done again and keep that part in "leftOut" (one entry each): the engine files each one as a ticket under the same parent, links it, and then closes this one.`;

// Files each undone part of `ticket`'s build as a ticket under its parent, on its line, that names the build; the build's result then
// names each filed ticket, so its done comment links them. Once per part (the key). A filing that fails throws: the build does not close.
// A build with no repository of its own (an outcome's) files each part in the repositories of the tickets the part names, one ticket
// for each; a part that names none is left to src/child.mjs repoFrom (the tickets on its Done-when line, if they share one), and only
// with no answer there is the owner asked (live, 2026-12-22: two parts filed with no repository, each asked).
const namedRepos = (db, adapters, ticket, part) => {
  const known = Array.isArray(adapters.repos) ? adapters.repos : null;
  const ids = [...new Set(part.match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? [])].filter(id => id !== ticket.id);
  return [...new Set(ids.map(id => db.ticket(id)?.repo).filter(r => r && (!known || known.includes(r))))];
};
export async function fileUndone(db, adapters, ticket, parts) {
  const holder = holderOf(db, ticket), line = lineOf(ticket), filed = [];
  for (const part of parts) {
    const repos = ticket.repo ? [ticket.repo] : namedRepos(db, adapters, ticket, part);
    for (const repo of repos.length ? repos : [null]) {
      const key = `undone:${ticket.id}:${slugOf(part)}${repos.length > 1 ? `:${repo}` : ''}`, where = repos.length > 1 ? ` (${repo})` : '';
      const id = await fileChild(db, adapters, holder, { key, title: `Build what ${ticket.id} left undone${where}: ${part}`.slice(0, 200), line, repo,
        body: `${ticket.id} closed with this part of its Done when not built: ${part}.\n\nLeft undone by ${ticket.id} (${ticket.title ?? ''}).\n\n## Done when\n- ${part}` });
      db.addEntry({ ticket: ticket.id, kind: 'note', key: `undone-filed:${ticket.id}:${id}`, body: { text: `Filed ${id} for the part left undone: ${part}` } });
      filed.push({ id, part });
    }
  }
  return filed;
}
