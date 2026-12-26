// A build's findings never close with it (live, 2026-12-20: a design review ended Done with "Gate: FAIL", three findings marked the
// owner's call, and none was asked or filed). Each finding that needs the owner becomes one question of its own, on a gate ticket
// beside the build, on the build's line; each other finding becomes a build ticket there. The finding key keeps both to one each: a
// second run, or the outcome review that finds them unasked in a child's report, asks and files nothing again.
import { fileChild, knownRepo } from './child.mjs';
import { raise, ruling, titleBody } from './questions.mjs';
import { findingsOf, labelOf, plainOf, TECH } from './picks.mjs';
import { isRef } from './pictures.mjs';
import { doneWhenDetail } from './stage.mjs';
import { ownerAnswers } from './watch.mjs';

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
// `result`: the words of a report are for people. An entry of a build is { part, state, repo }: `state` is running (something still
// runs), own (the ticket's own Done when) or new (separate work, filed in `repo`). `ticket` names an open ticket that already holds the
// part, `plan` the number (from 1) of the ticket of a review's plan that holds it. A part that is held is no undone part.
const entryOf = x => (typeof x === 'object' && x ? { part: String(x.part ?? x.title ?? x.text ?? ''), state: x.state, repo: x.repo, ticket: x.ticket, plan: x.plan, skipped: x.skipped } : { part: String(x ?? '') });
const listed = out => (Array.isArray(out?.leftOut) ? out.leftOut : out?.leftOut ? [out.leftOut] : []).map(entryOf).map(e => ({ ...e, part: e.part.replace(/\s+/g, ' ').trim() })).filter(e => e.part);
export const STATES = ['running', 'own', 'new'];
export function undoneEntries(out, skipped = () => false) {
  if (out?.status !== 'done') return [];
  const seen = new Set();
  return listed(out).filter(e => !e.ticket && !e.plan && !skipped(e) && !seen.has(e.part) && seen.add(e.part));
}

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
export const OPEN_BACK = parts => `Your "leftOut" list names these parts as open, and your plan has no ticket for them: ${parts.map(p => `"${p.slice(0, 300)}"`).join('; ')}. The engine files nothing from a review's summary text: your plan is the one place that files its findings. Add a ticket for each part to "tickets" with verdict more, each with its "line" and its "repo" (the repository it changes). A part that is no missing work (it waits on a date, on the owner or on another line, or an open ticket already holds it) is no open part: leave it out of "leftOut", or give it as {"part", "ticket": "<the open ticket that holds it>"}. A part that a ticket of your plan holds is {"part", "plan": <that ticket's number in your plan, from 1>}. Send the whole RESULT line again.`;

// A new part whose text equals the ticket's title or one of its Done-when lines exactly is a copy of the ticket: filed, it would file
// itself again at each end (live, 2026-12-22: three tickets in a row for one long job). The state decides the rest, never the words.
const FILED_TITLE = /^Build what \S+ left undone(?: \([^)]*\))?: /;
const flat = s => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').replace(/[.;]+$/, '').trim();
export const sameLine = (ticket, part) => [String(ticket?.title ?? '').replace(FILED_TITLE, ''), ...doneWhenDetail(ticket?.body).map(l => l.text)].some(l => flat(l) && flat(l) === flat(part));

const slugOf = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
// The tickets this ticket's builds already filed for parts left undone (id, part, state): a build ends more than once, and the agent may
// word the same part differently each time. The engine never compares words: the send-back lists them and the agent names the same work.
export function filedBefore(db, ticketId) {
  return db.entries(ticketId, 'note').filter(e => e.key?.startsWith(`undone-filed:${ticketId}:`)).map(e => {
    const id = e.key.slice(`undone-filed:${ticketId}:`.length).split(':')[0];
    return { id, part: String(e.body?.text ?? '').replace(/^Filed \S+ for the part left undone: /, ''), state: db.ticket(id)?.stage ?? 'unknown' };
  }).filter((f, i, all) => all.findIndex(g => g.id === f.id) === i);
}
export const UNDONE_BACK = (parts, before = []) => `Your "leftOut" list names these parts of the Done when as open: ${parts.map(p => `"${p.slice(0, 300)}"`).join('; ')}. Carry on and build them now. If a part cannot be built in this ticket, end done again and keep that part in "leftOut" (one entry each): the engine files each one as a ticket under the same parent, links it, and then closes this one.${before.length ? ` This ticket already filed: ${before.map(f => `${f.id} (${f.state}): "${f.part.slice(0, 200)}"`).join('; ')}. On each entry that is the same work as one of these, add "ticket": "<its id>" and the engine files nothing for it; this holds for a ticket that is stopped or cancelled too. An entry you still give as new is filed.` : ''}`;

// Files each undone part of `ticket`'s build as a ticket under its parent, on its line, that names the build; the build's result then
// names each filed ticket, so its done comment links them. Once per part (the key). A filing that fails throws: the build does not close.
// Each new part is filed in the repository its entry names (`repo`): no other field and no word of it chooses one.
export const UNDONE_TITLE = /^Build what (\S+) left undone/;
export const sourceOf = t => UNDONE_TITLE.exec(t?.title ?? '')?.[1] ?? null;
// The leftover tickets above `ticket` (itself first when it is one), by their source link; the last one's source is the root.
function chainUp(db, ticket) {
  const up = [], seen = new Set();
  for (let t = ticket; t && !seen.has(t.id) && sourceOf(t); t = db.ticket(sourceOf(t))) { seen.add(t.id); up.push(t); }
  return up;
}
export const CHAIN_MAX = 3;
// A chain's third leftover is not filed while another leftover of the chain has no build yet: its open parts go into the newest such one
// as Done-when lines. One whose build began or ended never takes a part: its pull request would merge without it, and the part be lost.
function chainTarget(db, ticket) {
  const up = chainUp(db, ticket);
  if (up.length < CHAIN_MAX - 1) return null;
  const root = sourceOf(up.at(-1)), inChain = t => { const u = chainUp(db, t); return u.length && sourceOf(u.at(-1)) === root; };
  return db.tickets().filter(t => t.id !== ticket.id && !['done', 'stopped'].includes(t.stage) && !db.runsOf(t.id).length && inChain(t))
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || (b.id > a.id ? 1 : -1))[0] ?? null;
}
const WAITS = id => `Waits for ${id}: it starts once ${id} is merged and done. If ${id} stops without being done, this ticket says so here and does not start by itself.`;

export async function fileUndone(db, adapters, ticket, entries) {
  const holder = holderOf(db, ticket), line = lineOf(ticket), filed = [];
  for (const { part, repo } of entries) {
    const key = `undone:${ticket.id}:${slugOf(part)}`;
    const into = chainTarget(db, ticket);
    if (into) {
      const cur = db.ticket(into.id), body = String(cur.body ?? '');
      if (!body.includes(`- ${part}`)) {
        const next = /^## Done when\s*$/m.test(body) ? `${body.replace(/\s*$/, '')}\n- ${part}\n` : `${body.replace(/\s*$/, '')}\n\n## Done when\n- ${part}\n`;
        await adapters.tracker?.updateBody?.(into.id, next);
        if (db.ticket(into.id)?.body !== next) db.upsertTicket({ id: into.id, source: cur.source, body: next }, { by: 'engine' });
      }
      db.addEntry({ ticket: ticket.id, kind: 'note', key: `undone-filed:${ticket.id}:${into.id}:${slugOf(part)}`, body: { text: `The chain of left-over tickets is long: the part went into ${into.id} as a Done when line, and no new ticket was filed: ${part}` } });
      filed.push({ id: into.id, part });
      continue;
    }
    const id = await fileChild(db, adapters, holder, { key, title: `Build what ${ticket.id} left undone: ${part}`.slice(0, 200), line, repo: knownRepo(repo, adapters.repos, adapters.repoInfo, ticket.repo), blockers: [ticket.id],
      body: `${ticket.id} closed with this part of its Done when not built: ${part}.\n\nLeft undone by ${ticket.id} (${ticket.title ?? ''}).\n\n${WAITS(ticket.id)}\n\n## Done when\n- ${part}` });
    db.addEntry({ ticket: ticket.id, kind: 'note', key: `undone-filed:${ticket.id}:${id}`, body: { text: `Filed ${id} for the part left undone: ${part}` } });
    filed.push({ id, part });
  }
  return filed;
}
