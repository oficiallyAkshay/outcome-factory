// A build's findings never close with it (live, 2026-12-20: a design review ended Done with "Gate: FAIL", three findings marked the
// owner's call, and none was asked or filed). Each finding that needs the owner becomes one question of its own, on a gate ticket
// beside the build, on the build's line; each other finding becomes a build ticket there. The finding key keeps both to one each: a
// second run, or the outcome review that finds them unasked in a child's report, asks and files nothing again.
import { fileChild } from './child.mjs';
import { raise, ruling, titleBody } from './questions.mjs';
import { findingsOf, labelOf, plainOf } from './picks.mjs';
import { isRef } from './pictures.mjs';
import { doneWhenDetail } from './stage.mjs';

export const FIX_IT = 'Fix it', KEEP = 'Keep it as it is';
const ASKED = 'build-finding:', MADE = 'finding-of:'; // the owner's question record; the filed ticket's (entry keys are unique)
// A report that says its gate failed ("Gate: FAIL", "Gate FAIL").
export const GATE_BACK = 'Your result says the gate failed and gives no "findings" list. Give "findings": one entry for each item that is still open, with "needsOwner": true on each one that is the owner\'s call. Leave out what this run finished: an item that is built, fixed or added is no finding. With no open item, give "findings": []. Send the whole RESULT line again.';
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

// A build that closes Done while its own report says part of its Done when is not built leaves that part on no open ticket (live,
// 2026-12-20: "Not done in this run: the findings page, ..." and "Not built: ... exporter progress, Export now and preview badges"
// both closed Done). The parts a report names as undone: each "Not done:", "Not built:", "Left out:" or "Still open:" sentence of its
// result (an "in this run" or "yet" between is read too), and each entry of its `leftOut` list. A sentence that names a filed ticket
// for it ("filed as X-12"), or says nothing is left, is no undone part. A sentence that only points to the `leftOut` list ("so they
// are in leftOut") is no part of its own when the list has entries: the entries are the parts (live, 2026-12-22: such a sentence was
// filed as a ticket whose Done when named no work that can be built).
// A label a report only quotes (a "Not built:" sentence) names no part: the closing quote follows its colon (live, 2026-12-22: a
// report that said how such a sentence is read was sent back to build that sentence).
const UNDONE = /\b(?:not (?:yet )?(?:done|built|met|finished|covered|made)(?: (?:in|during) this run| here| yet)?|left (?:out|undone|open)|still open)\s*:(?!["'`])\s*/gi;
const NONE = /^(?:nothing|none|n\/a|-)\b/i, FILED = /\bfiled (?:as|in|on|under)\s+[A-Z][A-Z0-9]*-\d+\b/;
const POINTS = /\b(?:in|see|under|on) (?:the |its )?["'`]?left\s?out["'`]?(?: list)?(?=[\s.,;)]|$)/i;
const sentenceOf = s => (/^([\s\S]*?\.)(?=\s+[A-Z(]|$)/.exec(s)?.[1] ?? s).replace(/\.$/, '').replace(/\s+/g, ' ').trim();
export function undoneParts(out) {
  if (out?.status !== 'done') return [];
  const text = typeof out.result === 'string' ? out.result : '', said = [];
  for (const m of text.matchAll(UNDONE)) said.push(sentenceOf(text.slice(m.index + m[0].length)));
  const left = out.leftOut, real = p => p && !NONE.test(p) && !FILED.test(p);
  const listed = (Array.isArray(left) ? left : left ? [left] : []).map(x => String(typeof x === 'object' ? x?.title ?? x?.text ?? '' : x).trim()).filter(real);
  return [...new Set([...said.filter(p => real(p) && !(listed.length && POINTS.test(p))), ...listed])];
}

// A review's plan is the one place that files its findings: the engine files nothing from a review's summary (live, 2026-12-22: a
// review's "what is left open" was filed as a build's part left undone, with no repository, before its plan filed the same work).
// The open parts a review names (as undoneParts reads them) that no ticket of its plan holds: a ticket holds a part when it names a
// ticket the part names, or shares two of its words (every one, when the part has fewer). A review that asks or waits files nothing.
const SMALL = new Set('this that with from have been will were when each both into them they their there which what also only more still open done left part parts ticket tickets line lines'.split(' '));
const stems = s => new Set((String(s ?? '').toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? []).filter(w => !SMALL.has(w)).map(w => w.slice(0, 4)));
const idsIn = s => String(s ?? '').match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? [];
const leavesOf = node => (node?.children?.length ? node.children.flatMap(leavesOf) : [node]);
const wordsOf = t => [t?.title, t?.body, t?.goal, t?.done, t?.lines].flat().filter(x => typeof x === 'string').join(' ');
export function leftOutParts(r) {
  if (!r || ['ask', 'wait'].includes(r.verdict)) return [];
  const plan = [...(r.verdict === 'more' ? r.tickets ?? [] : []), ...(r.verdict === 'files' ? (r.files ?? []).flatMap(leavesOf) : [])].map(wordsOf);
  const holds = (text, part) => {
    if (idsIn(part).some(id => idsIn(text).includes(id))) return true;
    const want = [...stems(part)], have = stems(text);
    return want.length > 0 && want.filter(w => have.has(w)).length >= Math.min(2, want.length);
  };
  return undoneParts({ ...r, status: 'done' }).filter(part => !plan.some(text => holds(text, part)));
}
export const OPEN_BACK = parts => `Your summary names these parts as open, and your plan has no ticket for them: ${parts.map(p => `"${p.slice(0, 300)}"`).join('; ')}. The engine files nothing from a review's summary: your plan is the one place that files its findings. Add a ticket for each part to "tickets" with verdict more, each with its "line" and its "repo" (the repository it changes). A part that is no missing work (it waits on a date, on the owner or on another line, or an open ticket already holds it) is no open part: say so in plain words, or name the ticket that holds it ("filed as X-12"). Send the whole RESULT line again.`;

// A part left undone that says the same as the ticket's own Done when (or its title) is no new ticket: filed, it is a copy of the
// ticket, and a ticket filed from a part left undone has that part as its Done when, so it would file itself again at each end
// (live, 2026-12-22: three tickets in a row for one long job). It says the same when it shares 60% of its words with one line, and
// two of them (every one, when it has fewer).
const FILED_TITLE = /^Build what \S+ left undone(?: \([^)]*\))?: /;
export function ownPart(ticket, part) {
  const want = [...stems(part)];
  if (!want.length) return false;
  const lines = [String(ticket?.title ?? '').replace(FILED_TITLE, ''), ...doneWhenDetail(ticket?.body).map(l => l.text)];
  return lines.some(l => { const have = stems(l), n = want.filter(w => have.has(w)).length; return n >= Math.min(2, want.length) && n >= 0.6 * want.length; });
}

const slugOf = s =>s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
export const UNDONE_BACK = parts => `Your result says these parts of the Done when are not done: ${parts.map(p => `"${p.slice(0, 300)}"`).join('; ')}. Carry on and build them now. If a part cannot be built in this ticket, end done again and keep that part in your result or in "leftOut" (one entry each): the engine files each one as a ticket under the same parent, links it, and then closes this one.`;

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
