// A build's findings never close with it (live, 2026-12-20: a design review ended Done with "Gate: FAIL", three findings marked the
// owner's call, and none was asked). Each finding that needs the owner becomes one question of its own, on a gate ticket beside the
// build, on the build's line; the finding key keeps it to one: a second run, or the outcome review that finds it unasked in a child's
// report, asks nothing again. A build files no ticket: each other finding, and each part it could not finish, is stored on the build's
// ticket as one record (recordMissing), and the review of its outcome files the fewest tickets that cover them.
import { fileChild, knownRepo } from './child.mjs';
import { copyOf, copyPool, auditStart, readCopies, copyRefusal } from './audit-copy.mjs';
import { raise, ruling, titleBody } from './questions.mjs';
import { findingsOf, labelOf, plainOf, TECH } from './picks.mjs';
import { isRef } from './pictures.mjs';
import { doneWhenDetail } from './stage.mjs';
import { filesTickets } from './filing-check.mjs';
import { noPick } from './roles.mjs';
import { designPath, designReview } from './design-gate.mjs';
import { ended, hasReview } from './board-facts.mjs';
import { ownerAnswers } from './watch.mjs';

export const FIX_IT = 'Fix it', KEEP = 'Keep it as it is';
const ASKED = 'build-finding:', MADE = 'finding-of:'; // the owner's question record; the gate ticket's (entry keys are unique)
// A result gives the state of its gate in one field: "gate": "pass" or "gate": "fail". The engine reads that field and nothing in the
// prose. A result with no "gate" field is a run that started before the field existed: it ends as it is.
export const GATE_BACK = 'Your result has "gate": "fail" and gives no "findings" list. Give "findings": one entry for each item that is still open, with "needsOwner": true on each one that is the owner\'s call. Leave out what this run finished: an item that is built, fixed or added is no finding. Send the whole RESULT line again with "gate" and "findings" as fields.';
export const GATE_AGREE = 'Your result has "gate": "fail" and an empty "findings" list. Give one entry in "findings" for each item that fails the gate, or give "gate": "pass" when nothing is open. Send the whole RESULT line again.';
export const FINDINGS_BACK = 'Your result has no "findings" field. Give "findings": one entry for each finding, or "findings": [] when there is none. Send the whole RESULT line again.';
export const gateFailed = out => /^fail(?:ed)?$/i.test(String(out?.gate ?? '').trim());
// A finding the build left to the owner says so in its `needsOwner` field. Its words decide nothing.
export const needsOwner = f => f?.needsOwner === true;
export const NEEDS_BACK = names => `Your result has "gate": "fail" and these findings have no "needsOwner" field: ${names.map(n => `"${n}"`).join('; ')}. Give "needsOwner": true on each finding that is the owner's call and "needsOwner": false on each other one. Send the whole RESULT line again.`;

// An audit result ranks its findings (`rank`: 1 is the most serious, each number once) and lists each finding it dropped in `dropped`,
// one entry { key, reason } each (an empty list says it dropped none). The engine stores both and sends a result without them back once.
export function rankFaults(out, found) {
  const faults = [], ranks = found.map(f => f.rank);
  if (found.length && (ranks.some(r => !Number.isInteger(r) || r < 1) || new Set(ranks).size !== ranks.length)) faults.push('"rank": give each finding its own whole number from 1, the most serious first');
  if (!Array.isArray(out?.dropped)) faults.push('"dropped": a list of the findings you dropped, one { "key", "reason" } each, or [] when you dropped none');
  else if (out.dropped.some(d => !d || typeof d !== 'object' || !String(d.key ?? d.title ?? '').trim() || !String(d.reason ?? '').trim())) faults.push('"dropped": each entry needs a "key" and a "reason"');
  return faults;
}
export const RANK_BACK = faults => `An audit result ranks its findings and gives the reason for each finding it dropped. Yours lacks: ${faults.join('; ')}. Send the whole RESULT line again with the fields.`;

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

// Ask each finding of `ticket`'s build that needs the owner once. found: findings as src/picks.mjs findingsOf reads them, pictures kept
// (src/pictures.mjs pictured). Returns { asked: [gate ids] }. A post that fails throws: the build does not close.
export async function askBuildFindings(db, adapters, rules, ticket, found) {
  const holder = holderOf(db, ticket), line = lineOf(ticket), asked = [];
  for (const f of found.filter(needsOwner)) {
    const key = `${ASKED}${ticket.id}:${f.key}`, made = `${MADE}${ticket.id}:${f.key}`, label = labelOf(f);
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
  return { asked };
}

// The findings a finished build left unasked: those of its last done run's agent output that need the owner, when its report says Gate
// FAIL and no question was asked. The outcome review reads them (src/steps.mjs outcome.children).
export function unaskedFindings(db, id) {
  const run = db.runsOf(id).filter(r => r.state === 'done').at(-1);
  const out = run && db.runSteps(run.id).map(s => s.output).find(o => o && typeof o === 'object' && Array.isArray(o.findings));
  if (!out || !gateFailed(out)) return [];
  return findingsOf(out).filter(f => needsOwner(f) && !db.entrySeq(`${ASKED}${id}:${f.key}`) && !db.entrySeq(`${MADE}${id}:${f.key}`));
}

// The owner's answers on build findings: Fix it files one build ticket on the build's line, Keep it as it is files nothing; the gate
// closes. Returns null when no answer waits (the tick goes on without a wait, like the engine's other answer readers), else the filing.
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
    // The copy check (src/audit-copy.mjs): a pick that a ticket of its repository already covers files nothing, and the answer says which.
    const repo = f.repo ?? db.ticket(e.ticket)?.repo ?? null;
    let copy = null;
    if (r.go || r.words) {
      const cand = { title: labelOf(f), body: f.text, repo }, opt = { since: auditStart(db, holder), skip: [holder], parentJob: adapters.tracker?.parentJob ?? 'review' };
      try { await readCopies(db, adapters.agent?.complete && (q => adapters.agent.complete(q)), [cand], opt); copy = copyOf(db, cand, copyPool(db, { repo, ...opt })); }
      catch (err) { throw new Error(copyRefusal(err)); }
    }
    if (copy) db.addEntry({ ticket: e.ticket, kind: 'note', key: `copy:${e.key}`, body: { text: `Not filed: ${copy.id} already covers "${labelOf(f)}".` } });
    else if (r.go || r.words) {
      await fileChild(db, adapters, holder, { key: `fix:${e.key}`, title: labelOf(f), line, repo: f.repo ?? db.ticket(e.ticket)?.repo ?? null,
        body: `${f.text}${r.words ? `\n\nThe owner said: ${r.words}` : ''}\n\nFound by ${e.ticket}; the owner picked ${r.choice ?? 'it'} on ${ask}.\n\n## Done when\n${doneOf(f).map(d => `- ${d}`).join('\n')}` });
    }
    db.tx(() => { db.setIntent(ask, 'closed', adapters.tracker?.name); db.addEntry({ ticket: e.ticket, kind: 'note', key: `done:${e.key}`, body: { text: `The owner answered ${r.choice ?? 'in words'} on ${ask}.` } }); });
  }
}

// The outcome review's share: each child of the outcome whose report says Gate FAIL and left findings of the owner unasked has them
// asked now, the same way its build would. Returns the count asked.
export async function askChildFindings(db, adapters, rules, outcome) {
  let n = 0;
  for (const c of db.children(outcome)) {
    const found = c.kind === 'gate' ? [] : unaskedFindings(db, c.id);
    if (!found.length) continue;
    n += (await askBuildFindings(db, adapters, rules, c, found)).asked.length;
  }
  return n;
}

// A build that closes Done while it leaves part of its Done when open puts that part in its `leftOut` list, one entry each (live,
// 2026-12-20: a build closed Done with "not built" parts on no ticket). The engine reads that list and nothing in the prose of
// `result`: the words of a report are for people. An entry of a build is { part, state, repo }: `state` is running (something still
// runs), own (the ticket's own Done when) or new (work this build could not finish, in `repo`). `ticket` names an open ticket that already holds the
// part, `plan` the number (from 1) of the ticket of a review's plan that holds it. A part that is held is no undone part.
const entryOf = x => (typeof x === 'object' && x ? { part: String(x.part ?? x.title ?? x.text ?? ''), state: x.state, repo: x.repo, ticket: x.ticket, plan: x.plan, skipped: x.skipped, line: x.line } : { part: String(x ?? '') });
const listed = out => (Array.isArray(out?.leftOut) ? out.leftOut : out?.leftOut ? [out.leftOut] : []).map(entryOf).map(e => ({ ...e, part: e.part.replace(/\s+/g, ' ').trim() })).filter(e => e.part);
const STATES = ['running', 'own', 'new', 'live']; // live: src/live-check.mjs
export function undoneEntries(out, skipped = () => false) {
  if (out?.status !== 'done') return [];
  const seen = new Set();
  return listed(out).filter(e => !e.ticket && !e.plan && !skipped(e) && !seen.has(e.part) && seen.add(e.part));
}

// A done build accounts for each Done-when item of its ticket, by number from 1 (live, 2026-12-26: a build closed done with 5 of 12
// scans recorded and left nothing in `leftOut`, so nothing was filed for the rest). An item is met when `met` holds { line, evidence }
// with a word of evidence, and open when a `leftOut` entry names it in `line`; an open item is then handled as any leftOut entry.
// The engine reads the numbers and never the prose. A ticket with no Done-when list owes none. Returns the numbers still unaccounted.
export function unaccountedLines(ticket, out) {
  if (out?.status !== 'done') return [];
  const n = doneWhenDetail(ticket?.body).length;
  const met = (Array.isArray(out.met) ? out.met : []).filter(m => m && typeof m === 'object' && String(m.evidence ?? '').trim()).map(m => Number(m.line));
  const open = listed(out).map(e => Number(e.line));
  return Array.from({ length: n }, (_, i) => i + 1).filter(i => !met.includes(i) && !open.includes(i));
}
export const ACCOUNT_BACK = (ticket, lines) => { const all = doneWhenDetail(ticket?.body); return `Your result gives no word on these Done-when items of the ticket: ${lines.map(i => `${i}. "${String(all[i - 1].text).slice(0, 200)}"`).join('; ')}. Send the whole RESULT line again. Give each item met as {"line": <its number from 1>, "evidence": "<what you read back>"} in "met", or open as an entry of "leftOut" with "line": <its number>, its "state" and "repo" (the engine handles it as any leftOut entry). Build any item you can still build first.`; };

// A part the owner told the ticket to skip (live, 2026-12-25: "skip only the npm publish. do the rest" was listed as left out, filed as
// a ticket and asked of him again). An entry marks it as `skipped: { ticket, round }`, the answer that said so. The mark counts only
// when that answer exists on this ticket, its outcome or a ticket under them, and is his: an answer the engine decided is none
// (ownerAnswers). Any other entry is an open part as before. No word of the part is read.
export function skipAnswer(db, ticket, e) {
  const m = e?.skipped;
  if (!m || typeof m !== 'object') return null;
  const scopes = [...new Set([ticket.id, holderOf(db, ticket)])];
  return scopes.flatMap(id => ownerAnswers(db, id)).find(a => a.ticket === m.ticket && a.round === m.round) ?? null;
}

// The owner's answers a skipped mark can name for this ticket: { ticket, round } each, from this ticket and its outcome.
export const answerMarks = (db, ticket) => [...new Set([ticket.id, holderOf(db, ticket)])].flatMap(id => ownerAnswers(db, id)).map(a => ({ ticket: a.ticket, round: a.round }));

export function skippedParts(db, ticket, out) {
  if (out?.status !== 'done') return [];
  const seen = new Set();
  return listed(out).flatMap(e => { const answer = skipAnswer(db, ticket, e); return answer && !seen.has(e.part) && seen.add(e.part) ? [{ part: e.part, answer }] : []; });
}

// Records each skipped part: one note on the ticket and one on its outcome with the part and his words, and the line the ticket serves
// is stored as `skipped` (a settled line, like waived and dropped: it is not met, and every reader shows who skipped it).
export function recordSkips(db, ticket, skips) {
  const holder = holderOf(db, ticket), line = lineOf(ticket);
  for (const { part, answer: a } of skips) {
    const text = `The owner skipped this part of ${ticket.id}, so no ticket is filed for it: ${part}. His words (${a.ticket}, round ${a.round}): ${a.said || a.asked}`;
    for (const id of new Set([ticket.id, holder])) db.addEntry({ ticket: id, kind: 'note', key: `skipped:${ticket.id}:${id}:${slugOf(part)}`, body: { text } });
    const l = line && holder !== ticket.id ? db.lines(holder).find(x => x.line === line) : null;
    if (l && l.state !== 'met') db.judgeLines(holder, 'engine', [{ line, state: 'met', value: 'skipped', evidence: `Skipped by the owner's answer on ${a.ticket}, round ${a.round}: ${part}`, settled: { kind: 'skipped', ticket: a.ticket, round: a.round } }]);
  }
}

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
export const OPEN_BACK = parts => `Your "leftOut" list names these parts as open, and your plan has no ticket for them: ${parts.map(p => `"${p.slice(0, 300)}"`).join('; ')}. The engine files nothing from a review's summary text: your plan is the one place that files its findings. Add to "tickets", with verdict more, the fewest tickets that cover them: one for each root cause, each with its "line" and its "repo" (the repository it changes). One ticket may hold several parts. A part that is no missing work (it waits on a date, on the owner or on another line, or an open ticket already holds it) is no open part: leave it out of "leftOut", or give it as {"part", "ticket": "<the open ticket that holds it>"}. A part that a ticket of your plan holds is {"part", "plan": <that ticket's number in your plan, from 1>}. Send the whole RESULT line again.`;

// A new part whose text equals the ticket's title or one of its Done-when lines exactly is the ticket itself: no ticket is filed for it,
// and the line's proof reads it (live, 2026-12-22: three tickets in a row for one long job). The state decides the rest, never the words.
const FILED_TITLE = /^Build what \S+ left undone(?: \([^)]*\))?: /; // a ticket an earlier engine filed for a part left undone
const flat = s => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').replace(/[.;]+$/, '').trim();
export const sameLine = (ticket, part) => [String(ticket?.title ?? '').replace(FILED_TITLE, ''), ...doneWhenDetail(ticket?.body).map(l => l.text)].some(l => flat(l) && flat(l) === flat(part));

const slugOf = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
export const UNDONE_BACK = parts => `Your "leftOut" list names these parts as open: ${parts.map(p => `"${p.slice(0, 300)}"`).join('; ')}. Finish them now, in this ticket. What you cannot finish stays in "leftOut" (one entry each, with its "repo") when you end done again: the engine reports it to the review of the outcome, and no ticket is filed for it.`;
// The same send-back for a ticket under no open outcome: no review reads what it leaves open, so the part stays on the ticket.
export const ALONE_BACK = parts => `This ticket is under no open outcome, so no review reads what it leaves open: ${parts.map(p => `"${p.slice(0, 300)}"`).join('; ')}. Finish them now, in this ticket. What you cannot finish stays in "leftOut" when you end done again: the engine keeps it on this ticket, and no ticket is filed for it.`;
// The owner's earlier answers a send-back of open parts names, so a part one of them dropped is marked and never asked again.
// `answers`: { ticket, round } each (answerMarks). With none, there is nothing to say.
export const MARKS_BACK = answers => (answers.length ? `The owner answered earlier: ${answers.map(a => `${a.ticket} round ${a.round}`).join(', ')}. A part which one of those answers dropped or skipped is marked "skipped":{"ticket":"..","round":..} on its "leftOut" entry, with that ticket and round, and is never asked again: mark it and end done.` : '');

// May a build of this ticket file tickets? Only when that is the ticket's own job: it is an audit, its Done when says that it files, or it is
// an audit ruled no pick. Every other gap is the review's to file. The filing plan of a result (src/end-checks.mjs filePlan) and a call from
// the build itself (src/api.mjs, the ticket door) follow this one rule.
export const buildFiles = (db, ticket, job) => job === 'audit' || filesTickets(ticket) || noPick(ticket, ticket?.parent ? db.ticket(ticket.parent) : null);
// Why a call from the agent of run `id` may not file, or null. A run this board does not hold (an agent that tries a second engine) and
// the runs of an outcome are no build of it.
export function buildRefusal(db, id, parentJob = 'review', apps = null) {
  const run = db.run(id), t = run && db.ticket(run.ticket);
  // A design audit with `Owner review: no` files its own fixes.
  const audits = run && t && designPath({ brief: db.step(id, 'design/brief')?.output }) === 'audit' && designReview(db, t, apps) === 'no';
  if (!t || hasReview(t, parentJob) || buildFiles(db, t, run.job) || audits) return null;
  return `nothing was filed: this call comes from the build of ${t.id}, and a build files no tickets. Finish the work in ${t.id}. Put what you cannot finish in "leftOut" of your result, and the review of the outcome files what is missing.`;
}

// Whether a review will read what this ticket left open: its parent has a review of its own and has not ended. A build ticket that only
// holds children has none. With no review nobody files its missing part, so the part is the ticket's own: it goes back once and is then
// kept on the ticket (src/end-checks.mjs undoneBack).
export const reviewed = (db, ticket, parentJob = 'review') => { const p = ticket?.parent ? db.ticket(ticket.parent) : null; return hasReview(p, parentJob) && !ended(p); };

// The parts and findings of that record (src/missing.mjs), as the build named them.
const cutText = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
export const missingPart = ({ part, state, repo }, { repos, repoInfo, own = null } = {}) => ({ part: cutText(part, 1000), state, repo: knownRepo(repo, repos, repoInfo, own) });
export const missingFinding = (f, own = null) => ({ key: f.key, title: cutText(labelOf(f), 200), text: cutText(f.text, 2000), repo: f.repo ?? own });
export { missingOf, recordMissing } from './missing.mjs';
