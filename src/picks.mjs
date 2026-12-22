// Audit findings go to the owner as a pick. When an agent step ends with findings, the step does not finish: it opens one
// multi-pick question (one option per finding, "None of these", "Something else") and waits. The owner's answer files the
// picked findings as Backlog tickets under the ticket's conductor, and only then does the step end (owner, 2026-12-09).
// Findings come from the result's `findings` list ({ key, title, problem, evidence, done, line, repo }); the comment form
// "Four findings for the owner to pick: (1) name: text (2) name: text", which agents still write, is read when there is no list.
import { fileTree } from './outcome-file.mjs';
import { picksPlan, preferencesFor } from './filing.mjs';
import { doneWhenDetail } from './stage.mjs';
import { ask } from './questions.mjs';
import { isRef, seen, paired, ASK_PAIR } from './pictures.mjs';
import { isPickGated } from './roles.mjs';
import { NO_CHANGE } from '../adapters/github.mjs';
import { documentsOf, textOf } from './documents.mjs';
import { question } from './until.mjs';
import { brokeTitle, brokeBody } from './failure.mjs';
import { SIDE_JOBS } from './burst.mjs';

export const NONE = 'None of these';
export const ELSE = 'Something else';

const slug = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').split('-').slice(0, 8).join('-');
// A short title is cut at a word, never in one. The finding's text itself is never cut: the page wraps it.
export const clip = (s, n) => {
  const t = String(s);
  if (t.length <= n) return t;
  const head = t.slice(0, n - 3), at = head.lastIndexOf(' ');
  return `${(at > 0 ? head.slice(0, at) : head).replace(/[\s,;:]+$/, '')}...`;
};

// A result that skips the `findings` list gives its findings in free forms: "(1) name: text", "1. Title. Current: ...", "1 Title: ...".
// Agents still write them, so the loose reader stays: it takes a numbered list that runs 1, 2, 3... with each number after a sentence
// start. The last step of a job that must ask the owner reads with it (src/runner.mjs), and so does the repair of finished tickets.
const TAIL = /\s*(?:Lessons:|Fails:|Fails first|Recommendation:|Full list|CI time:|Tests:|No code changed|Nothing (?:is )?filed|RESULT:)[\s\S]*$/;
// A list of finished work is no findings list (live: a build's "New in this run: (1) a fixture ... (2) a fault found and fixed" was
// filed as two tickets for work it had just pushed). A list its lead-in names as new, done, built or fixed in this run is skipped, and
// a later list is read in its place; an item whose first sentence says it is fixed or added is no finding.
const MADE_LIST = /(?:\b(?:new|done|built|made|fixed|added|shipped|finished|changed)\b[^.;:!?\n]*\b(?:in|during|by) this (?:run|build|change)|\bthis (?:run|build|change) (?:built|made|fixed|added|shipped|changed|did)|(?:^|[.;!?\n]\s*)(?:done|built|made|fixed|added|shipped|changed))\s*:?\s*$/i;
const NOT_MADE = /\b(?:not|never|nothing)\b|n't\b/i;
const MADE_ITEM = /\b(?:and|now|is|was|are|were|been|already) (?:fixed|added)\b|^(?:fixed|added)\b|\b(?:fixed|added)$/i;
const leadIn = s => s.split(/(?<=[.;!?\n])\s*/).at(-1) ?? '';
function looseFindings(text) {
  const t = String(text ?? '');
  const marker = n => new RegExp(`(?:^|\\n|[.;:)!?]\\s+)\\(?${n}[.)]?\\s+(?=\\**[A-Za-z])`, 'g');
  let at = [];
  for (let from = 0; ;) {
    at = [];
    for (let n = 1; n < 200; n++) {
      const re = marker(n); re.lastIndex = at.length ? at.at(-1).end : from;
      const m = re.exec(t);
      if (!m) break;
      at.push({ n, start: m.index, end: m.index + m[0].length });
    }
    if (at.length < 2) return [];
    const lead = leadIn(t.slice(from, at[0].start + 1));
    if (!MADE_LIST.test(lead) || NOT_MADE.test(lead)) break;
    from = at[0].end;
  }
  return at.map((m, i) => {
    let body = t.slice(m.end, i + 1 < at.length ? at[i + 1].start + 1 : t.length).replace(/\*\*/g, '').trim();
    if (i + 1 === at.length) body = body.replace(TAIL, '').trim();
    const named = /^([a-z0-9][a-z0-9-]{5,}):\s+([\s\S]*)$/.exec(body);
    const head = (named ? named[2] : body).split(/(?<=[.:])\s/)[0].replace(/[.:]$/, '');
    const key = slug(named ? named[1] : head) || `finding-${i + 1}`;
    return { key, title: clip(head, 120), text: (named ? named[2] : body).trim(), made: MADE_ITEM.test(head) };
  }).filter(f => f.text && !f.made).map(({ made, ...f }) => f);
}

// A finding's optional `done` (a list of checkable lines, or one line) and `line` (the Done-when line of the outcome it serves).
// A finding's labeled pictures (Before and After), in order.
const shotsOf = f => (Array.isArray(f?.images) ? f.images : []).filter(s => typeof s?.image === 'string' && s.image.trim())
  .map(s => ({ label: String(s.label ?? '').trim().slice(0, 80), image: s.image.trim(), ...(typeof s.shows === 'string' && s.shows.trim() ? { shows: s.shows.trim() } : {}) }));
const doneOf = d => (Array.isArray(d) ? d : typeof d === 'string' ? [d] : []).map(x => String(x ?? '').trim()).filter(Boolean);

export function findingsOf(out, { loose = false } = {}) {
  if (Array.isArray(out?.findings)) {
    return out.findings.filter(f => f && typeof f === 'object').map((f, i) => ({
      key: slug(f.key ?? f.title) || `finding-${i + 1}`, title: String(f.title ?? f.key ?? '').trim(), ...(typeof f.repo === 'string' && f.repo.trim() ? { repo: f.repo.trim() } : {}),
      ...(doneOf(f.done).length ? { done: doneOf(f.done) } : {}), ...(Number.isInteger(f.line) && f.line >= 1 ? { line: f.line } : {}),
      ...(typeof f.image === 'string' && f.image.trim() ? { image: f.image.trim() } : {}), ...(shotsOf(f).length ? { images: shotsOf(f) } : {}), ...(typeof f.visible === 'boolean' ? { visible: f.visible } : {}), ...(typeof f.shows === 'string' && f.shows.trim() ? { shows: f.shows.trim() } : {}),
      ...(f.problem ? { plain: String(f.problem).trim() } : {}), ...((f.detail ?? f.evidence) ? { detail: String(f.detail ?? f.evidence).trim() } : {}),
      text: [f.problem, (f.detail ?? f.evidence) && `Evidence: ${f.detail ?? f.evidence}`].filter(Boolean).join(' ').trim() || String(f.title ?? '').trim() })).filter(f => f.key);
  }
  const m = /for the owner to pick:\s*([\s\S]*)$/i.exec(typeof out?.result === 'string' ? out.result : '');
  if (!m) return loose ? looseFindings(out?.result) : [];
  const body = m[1].replace(/\s*Nothing (?:is )?filed[\s\S]*$/i, '');
  const parts = body.split(/\((\d+)\)\s*/).slice(1); // [n, text, n, text...]
  const found = [];
  for (let i = 0; i < parts.length; i += 2) {
    const t = String(parts[i + 1] ?? '').trim();
    const c = /^([a-z0-9][a-z0-9-]*):\s*([\s\S]*)$/i.exec(t);
    const key = slug(c ? c[1] : t) || `finding-${found.length + 1}`;
    found.push({ key, title: key, text: (c ? c[2] : t).trim() });
  }
  const listed = found.filter(f => f.text);
  // The phrase is there but its items are not "(n) name: text" (the lost audits wrote "1. Title. Current: ..." after it): the loose reader takes them.
  return !listed.length && loose ? looseFindings(out?.result) : listed;
}

// What the owner reads as a choice: the finding's short title in sentence case, never its slug. Its own title when it has one that is
// not a slug, else the first clause of its text; cut at the first ':', ';', ' - ', or ', which' / ', so' / ', and' / ', but' / ', because'
// break, at most about 80 characters at a word boundary, no trailing period. The internal key stays the slug (the idempotency key).
const LABEL_MAX = 80;
const isSlug = x => /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(String(x ?? '').trim());
// A finding's own title is shown in full (owner, 2026-12-18: "Text seems cut off"); only one that came already cut is taken back to a clause.
function readable(x, own = false) {
  let t = String(x ?? '').replace(/\s+/g, ' ').replace(/\s*\([^()]*\)/g, '').trim(); // a "(kind, size)" tag or a "(file:line)" never shows in a label
  const whole = own && !/(?:\.{3}|…)$/.test(t);
  const cut = whole ? -1 : t.search(/:|;| - |, (?:which|so|and|but|because)\b/);
  if (cut > 0) t = t.slice(0, cut);
  t = t.replace(/\s*(?:\.{3}|…)$/, '');
  if (!whole && t.length > LABEL_MAX) { const c = t.slice(0, LABEL_MAX + 1), sp = c.lastIndexOf(' '); t = sp > LABEL_MAX / 2 ? c.slice(0, sp) : t.slice(0, LABEL_MAX); }
  t = t.replace(/[\s.,;:]+$/, '').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}
export function labelOf(f) {
  const own = String(f?.title ?? '').trim();
  return (own && !isSlug(own) ? readable(own, true) : readable(f?.text)) || readable(String(f?.key ?? '').replace(/-/g, ' ')) || 'Finding';
}
// A sentence cut short with "…" or "..." (owner, 2026-12-18: "why is text getting ellipsified ... mid stence"). A finding is handed
// over whole: a cut one is mended from the run's report, which holds the full text, and else sent back to the run (src/runner.mjs).
const CUT = /(?:…|\.{3})(?=["')\]*]*(?:\s|$))/;
const FIELDS = ['title', 'text', 'plain', 'detail'];
export const cutFindings = list => (list ?? []).filter(f => FIELDS.some(k => CUT.test(String(f?.[k] ?? ''))));
const flat = s => String(s ?? '').replace(/\*\*|__|`/g, '').replace(/[ \t]+/g, ' ');
// Each cut sentence of `s` whose start the reports hold is written out to its end as the reports give it; one they lack stays as it is.
export function mendCut(s, reports = []) {
  const lines = reports.flatMap(r => flat(r).split('\n')).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return s;
  return String(s).replace(/([^\n]*?)(?:…|\.{3})(?=["')\]*]*(?:\s|$))/g, (all, head) => {
    const frag = head.split(/(?<=[.!?:|])\s+/).at(-1).trim();
    if (frag.length < 12) return all;
    for (const l of lines) {
      const at = l.indexOf(frag);
      if (at < 0) continue;
      const rest = l.slice(at + frag.length);
      if (!rest.trim() || /^\s*(?:…|\.{3})/.test(rest)) continue;
      const m = /^(.*?[.!?])(?=\s|$)|^(.*?)\s\|/.exec(rest);
      return `${head.slice(0, head.lastIndexOf(frag))}${frag}${(m ? m[1] ?? m[2] : rest).trimEnd()}`;
    }
    return all;
  });
}
export const mendFindings = (list, reports) => list.map(f => ({ ...f, ...Object.fromEntries(FIELDS.filter(k => typeof f[k] === 'string').map(k => [k, mendCut(f[k], reports)])) }));
// What the run reads back when its findings are cut.
export const CUT_BACK = names => `Your findings ${names.map(n => `"${n}"`).join(', ')} cut a sentence short with "…" or "...". The owner reads each finding whole, and a ticket filed from it holds its text. Send the same findings list again with each Current, Result and Expected sentence written out in full, and change nothing else.`;

// An open pick question whose findings were cut takes their full text from the run's attached report: its choices, its evidence and
// the stored picks a ticket is filed from. Safe to run at every start: a question with no cut finding the report can mend is skipped.
export function mendCutPicks(db) {
  let made = 0;
  for (const r of db.raw.prepare(`SELECT ticket, round FROM entries WHERE kind='question' AND body LIKE '%"picks"%'`).all()) {
    const open = db.openQuestion(r.ticket);
    if (!open || open.round !== r.round || !cutFindings(open.body.picks).length) continue;
    const kept = db.runsOf(r.ticket).flatMap(x => db.runInputs(x.id)).filter(i => i.role === 'documents').flatMap(i => { try { return JSON.parse(String(db.blob(i.hash)?.data)).documents ?? []; } catch { return []; } });
    const reports = [...documentsOf(open.body), ...kept].map(a => textOf(db, a));
    const picks = mendFindings(open.body.picks, reports);
    if (JSON.stringify(picks) === JSON.stringify(open.body.picks)) continue;
    const mend = t => (typeof t === 'string' ? mendCut(t, reports) : t);
    db.setQuestionView(r.ticket, r.round, { ...(db.questionView(r.ticket, r.round) ?? {}), picks,
      choices: (open.body.choices ?? []).map(c => (c?.description ? { ...c, description: mend(c.description) } : c)),
      ...(Array.isArray(open.body.evidence) ? { evidence: open.body.evidence.map(mend) } : {}) });
    made++;
  }
  return made;
}

// Labels for a list of findings (each with key, title, text): unique, never a slug, and never one of the two fixed choices.
function labelled(list) {
  const seen = new Set([NONE.toLowerCase(), ELSE.toLowerCase()]);
  return list.map(f => {
    const base = labelOf(f); let label = base, n = 2;
    while (seen.has(label.toLowerCase())) label = `${base} (${n++})`;
    seen.add(label.toLowerCase());
    return { ...f, label };
  });
}

// What the owner reads under a choice (owner, 2026-12-09: "human unreadable"): at most three short sentences of the finding's plain
// problem. A sentence that holds a path, a line number, a run id, a commit or code stays out (it is evidence, kept whole in the
// question's evidence and in the filed ticket), and so does a sentence that only repeats the label.
const TECH = /`|\b[\w.-]+(?:\/[\w.-]+){2,}|\b[\w-]+\/[\w-]+\.\w+|\b[\w-]+\.(?:m?js|cjs|json|ya?ml|md|ts|tsx|swift|py|sh|toml|html|css|plist)\b|\b[\w.-]+:\d+(?:-\d+)?\b|\brun \d{6,}|\b[0-9a-f]{9,40}\b/i;
const sentences = t => String(t ?? '').split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/).map(x => x.trim()).filter(Boolean);
const same = (a, b) => String(a).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === String(b).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export function plainOf(f, label = '') {
  const own = typeof f?.plain === 'string' ? f.plain : String(f?.text ?? '').split(/\s*\b(?:Evidence|Where|Repro|Detail):/)[0];
  const marks = /\b(?:Current|Result|Expected|Problem|Fix):\s*/g;
  return sentences(own.replace(marks, '')).filter(x => !TECH.test(x) && !same(x, label) && !same(x, f?.title ?? '')).slice(0, 3).join(' ');
}

// The one line above a pick question's choices.
export const PICK_BODY = 'Each choice is one finding: the work you pick is filed and fixed, and None of these files nothing.';

// The question the findings make. A choice is the finding's readable label; its description is its text; picks keep label and key
// together, so an answer that names a label (or the old slug) maps back to the key.
// again: the owner's last answer named no finding, so the same question is asked once more and says so.
export function pickQuestion(findings, { again = false, repo = null, shots = [] } = {}) {
  const seen = new Set();
  const list = labelled(findings.map(f => { let k = f.key, n = 2; while (seen.has(k)) k = `${f.key}-${n++}`; seen.add(k); return { ...f, key: k }; }));
  // Each choice shows its finding's picture; the run's other pictures stay on the question.
  const attachments = [...new Map([...list.flatMap(f => [f.picture, ...(f.pictures ?? [])]).filter(Boolean), ...shots].map(p => [p.hash, p])).values()];
  // A finding's Before and After, each a picture the page can draw, labeled and in order.
  const shown = f => (f.images ?? []).filter(s => isRef(s?.image)).map(({ label, image }) => ({ label, image }));
  return {
    ...(attachments.length ? { attachments } : {}),
    body: [again && 'Your answer did not match a finding.', PICK_BODY].filter(Boolean).join('\n'),
    text: `The audit${repo ? ` of ${String(repo).split('/').pop()}` : ''} found ${list.length} thing${list.length === 1 ? '' : 's'} to fix. Pick the ones to fix, or pick none.`,
    choices: [...list.map(f => { const d = plainOf(f, f.label); return { label: f.label, ...(d ? { description: d } : {}), ...(isRef(f.image) ? { image: f.image } : {}), ...(shown(f).length ? { images: shown(f) } : {}) }; }), { label: NONE, description: 'Nothing is filed. The findings stay unfixed.' }, { label: ELSE, description: 'Type what to file instead' }],
    multi: true, class: 'owner', suggestion: list[0].label,
    evidence: list.map(f => `${f.label}: ${f.text}`),
    picks: list.map(({ key, label, title, text, plain, detail, repo, done, line, image, picture, images, pictures }) => ({ key, label, title, text, ...(isRef(image) ? { image } : {}), ...(picture ? { picture } : {}), ...(shown({ images }).length ? { images: shown({ images }) } : {}), ...(pictures?.length ? { pictures } : {}), ...(plain ? { plain } : {}), ...(detail ? { detail } : {}), ...(repo ? { repo } : {}), ...(done ? { done } : {}), ...(line ? { line } : {}) })),
  };
}

// Which findings an answer picked. Words other than a label name nothing; "None of these" wins over any label. An answer may name a
// finding by its label or by its old slug; keys are returned. A label with a comma in it is read whole.
// none: the owner said "None of these". unread: the answer named no finding and no words to file, so nothing is decided yet.
export function picksOf(question, a) {
  const labels = (question?.choices ?? []).map(c => (typeof c === 'string' ? c : c?.label)).filter(Boolean);
  const picks = question?.picks ?? [];
  const names = new Map(labels.map(l => [l.toLowerCase(), l]));
  for (const p of picks) if (p.label && !names.has(String(p.key).toLowerCase())) names.set(String(p.key).toLowerCase(), p.label); // the old slug still resolves
  const commas = [...names.keys()].filter(k => /[,;]/.test(k)).sort((x, y) => y.length - x.length);
  const found = [];
  const pieces = [a?.choice, a?.text].flatMap(v => {
    let t = String(v ?? '');
    for (const k of commas) { const i = t.toLowerCase().indexOf(k); if (i >= 0) { found.push(names.get(k)); t = t.slice(0, i) + ';' + t.slice(i + k.length); } }
    return t.split(/[;\n,]+/);
  });
  const tokens = pieces.map(v => names.get(String(v ?? '').toLowerCase().trim())).filter(Boolean).concat(found);
  // words: what he wrote besides the labels. A pick with words is a change he asks for, not a pick (owner, 2026-12-16).
  const words = pieces.filter(v => !names.has(String(v ?? '').toLowerCase().trim()) && /[\p{L}\p{N}]/u.test(v)).map(v => v.trim()).join('\n');
  if (tokens.includes(NONE)) return { keys: [], other: '', none: true, unread: false, words };
  const keyOf = l => picks.find(p => (p.label ?? p.key) === l)?.key ?? l;
  const keys = [...new Set(tokens.filter(l => l !== ELSE).map(keyOf))];
  const other = tokens.includes(ELSE) ? String(a?.text ?? '').replace(new RegExp(ELSE, 'ig'), '').trim() : '';
  return { keys, other, none: false, unread: !keys.length && !other, words: other ? '' : words };
}

// An open pick question that was asked with slug labels (no label on its picks) gets a reader's view with readable labels: the entry
// stays as it was asked, and an answer by the old slug still resolves. Safe to run at every start: a question that has labels is skipped.
export function backfillPickLabels(db) {
  let made = 0;
  for (const r of db.raw.prepare(`SELECT ticket, round FROM entries WHERE kind='question' AND body LIKE '%"picks"%'`).all()) {
    const open = db.openQuestion(r.ticket);
    if (!open || open.round !== r.round || !Array.isArray(open.body.picks) || !open.body.picks.length) continue;
    // A description cut short by the earlier clip (it ends in "...") is stored again in full from the pick's own text.
    const cut = (open.body.choices ?? []).some(c => /\.\.\.$/.test(c?.description ?? '') && open.body.picks.some(p => (p.text ?? '').length > (c.description ?? '').length - 3 && String(p.text).startsWith(String(c.description).slice(0, -3))));
    if (open.body.picks.every(p => p.label) && !cut) continue;
    const view = pickQuestion(open.body.picks);
    db.setQuestionView(r.ticket, r.round, { ...(db.questionView(r.ticket, r.round) ?? {}), text: open.body.text, choices: view.choices, suggestion: view.suggestion, evidence: view.evidence, picks: view.picks });
    made++;
  }
  return made;
}

// An open question asked with no body gets one in its reader's view (the entry stays as it was asked): a pick question its one line,
// a repeat failure its plain title and body (its raw error stays in the evidence), any other the engine's suggestion. Safe at every start.
export function backfillBodies(db) {
  let made = 0;
  for (const t of db.openQuestionIds()) {
    const open = db.openQuestion(t);
    if (!open || (typeof open.body.body === 'string' && open.body.body.trim())) continue;
    const b = open.body, broke = /^This (?:step )?keeps breaking\b/.test(String(b.text ?? ''));
    const cause = broke ? (b.evidence ?? []).map(String).find(e => e.startsWith('Cause: '))?.slice(7) : null;
    const body = Array.isArray(b.picks) && b.picks.length ? PICK_BODY : broke ? brokeBody(cause) : `The engine suggests: ${b.suggestion}.`;
    db.setQuestionView(t, open.round, { ...(db.questionView(t, open.round) ?? {}), ...(broke ? { text: brokeTitle(t) } : {}), body });
    made++;
  }
  return made;
}

// Is this step's result put to the owner as a pick? The ticket's role record says so: audit-pick or owner-review (the tracker reads it
// from the role links), and the audit runbook always does. A role read that fails counts as gated: findings are never filed or dropped
// unasked, and the owner can answer "None of these".
// A result that says its findings are "for the owner to pick:" asks too, with no role: the agent itself named them the owner's.
export async function pickGated(adapters, ticket, runbook, out = null) {
  if (runbook?.id === 'audit') return true;
  if (/for the owner to pick:/i.test(typeof out?.result === 'string' ? out.result : '')) return true;
  try { return isPickGated(await adapters?.tracker?.roles?.(ticket.id)); } catch { return true; }
}

// A step whose ticket must put its result to the owner as a pick (the ticket's role record says audit-pick or owner-review, or the
// runbook is the audit) may not end with nothing to ask. This is the check of that rule: true when the role record says so. A role
// read that fails is not a pick need (the ticket may be any build); a result that carries findings is still asked (pickGated).
// 'must': the runbook is the audit or says `asks: true`, or the ticket has the role audit-pick: no question and no plain "no findings" fails the step.
// 'should': the ticket has the role owner-review (a build for his look may end with nothing to ask): the run goes on, and the ticket says why it asked nothing.
export async function pickRequired(adapters, ticket, runbook) {
  if (runbook?.id === 'audit' || runbook?.asks === true) return 'must';
  // The role is about the ticket's own work. A side job on the ticket (its done report, the filing of its picks, a proof check)
  // writes about that work and has nothing to pick: the done report of an audit ticket failed 4 times with "no question for the owner".
  if (SIDE_JOBS.has(runbook?.id)) return false;
  try {
    const roles = (await adapters?.tracker?.roles?.(ticket.id)) ?? [];
    return roles.includes('audit-pick') ? 'must' : isPickGated(roles) ? 'should' : false;
  } catch { return false; }
}

// Does the result say, in so many words, that there is nothing to pick? An empty `findings` list, or text that says "no finding(s)" /
// "nothing to fix" and holds no numbered list and no "for the owner's pick" phrase. Anything else with no readable list is a fault.
export function declaresNoFindings(out) {
  if (Array.isArray(out?.findings)) return out.findings.length === 0;
  if (out?.findings === 0) return true;
  const t = typeof out?.result === 'string' ? out.result : '';
  if (/for (?:the owner|your|his) (?:to )?pick|\(?\b1[.)]\s+\**[A-Za-z]/i.test(t)) return false;
  return /\bno findings?\b|\bnothing to (?:fix|pick)\b|\bfound nothing\b|\bno issues? found\b/i.test(t);
}

// Where the picks go: the audit's conductor (its parent; the audit itself when it has none). line: the Done-when line of that
// conductor the new outcome serves, when the conductor has it: the finding's named line, else the audit's own.
function placeOf(db, ticket, wanted) {
  const parent = ticket.parent ?? ticket.id;
  const p = db.ticket(parent);
  const n = db.lines(parent).length || doneWhenDetail(p?.body).length;
  const mine = [ticket.line].flat().find(x => Number.isInteger(x) && x >= 1) ?? null;
  return { parent, line: n ? [wanted, mine].find(x => Number.isInteger(x) && x >= 1 && x <= n) ?? null : null };
}

// The owner's answer to the pick question. The picks are recorded as a `pick` entry on the audit ticket (the findings, the answer);
// the shape they are filed in is decided by the outcome review of the outcome that holds the audit (src/filing.mjs: the review gets
// the answer and the findings in its context, and the audit-pick preferences). A pick whose audit has no outcome to review (no
// parent that runs the review) is filed at once by the deterministic fallback, which follows the same preference (per repository,
// one compound outcome). The text is screened first, like any filed work. rules.repos: the repository names the config lists, when it
// lists any; a finding that names another repository is not filed unasked: it throws { needRepo: { key, title, repo } } and the
// caller asks "file under which repository?". chosen holds the owner's answers, by pick key.
// Returns the picked keys (recorded) or the ids filed (at once).
export async function filePicks(db, adapters, rules, ticket, round, question, a, chosen = {}) {
  const { keys, other } = picksOf(question, a);
  const by = new Map((question.picks ?? []).map(p => [p.key, p]));
  const known = Array.isArray(rules?.repos) ? rules.repos : null;
  const children = keys.map(k => by.get(k)).filter(Boolean).map(p => {
    const repo = chosen[p.key] ?? p.repo ?? ticket.repo ?? null; // the owner's answer, else the finding's own repository, else the ticket's
    if (known && p.repo && !chosen[p.key] && !known.includes(p.repo)) throw Object.assign(new Error(`file under which repository? ${p.repo} is not in the config`), { needRepo: { key: p.key, title: p.title || p.key, repo: p.repo, known } });
    return { key: p.key, title: p.title || p.key, body: p.text, done: p.done, repo, ...(Number.isInteger(p.line) ? { line: p.line } : {}) };
  });
  if (other) children.push({ key: 'else', title: clip(other.split('\n')[0], 100), body: other, repo: ticket.repo ?? null });
  if (!children.length) return [];
  const wanted = keys.map(k => by.get(k)?.line).find(Number.isInteger);
  const { parent, line } = placeOf(db, ticket, wanted);
  const answerText = [a?.choice, a?.text].filter(Boolean).join('; ');
  const up = ticket.parent ? db.ticket(ticket.parent) : null;
  if (up && (up.job === (adapters?.tracker?.parentJob ?? 'review') || db.children(up.id).some(c => c.kind !== 'gate' && c.id !== ticket.id) || db.lines(up.id).length)) {
    db.addEntry({ ticket: ticket.id, kind: 'pick', key: `picked:${ticket.id}:${round}`, body: { ticket: ticket.id, round, title: ticket.title ?? ticket.id, answer: answerText, repo: ticket.repo ?? null, ...(line ? { line } : {}), findings: children } });
    return children.map(c => c.key);
  }
  const r = await fileTree(db, adapters, rules, { key: `pick:${ticket.id}:${round}`, parent, line, source: ticket.id, answer: answerText,
    approved: true, plan: picksPlan({ auditTitle: ticket.title ?? ticket.id, findings: children, prefs: preferencesFor(rules, db, ticket, ['audit-pick']) }) });
  return r.children;
}

// Take back a ticket that finished with findings and never asked the owner (the engine before this change did that). It opens
// again, a new waiting run holds the pick question, and the steps the old run finished stay finished: the answer files the
// picks and the run ends. The findings are the make step's result of the ticket's last run, or `result` (a comment's text)
// when the caller gives it. A ticket already taken back, or with an open question, is left alone: a repeat changes nothing.
export function reopenForPicks(db, id, { result = null, findings = null, tracker = null } = {}) {
  const t = db.ticket(id);
  if (!t) return { added: false, reason: 'no ticket' };
  if (db.keyed(`picks-reopen:${id}`).length) return { added: false, reason: 'already taken back' };
  if (db.openQuestion(id)) return { added: false, reason: 'a question is open' };
  // A run that stopped at the outbound screen after its audit step (it waits on a later step) is not finished: the pick question
  // goes into that run, on the step it waits at, and that step ends as "no change" once the picks are filed (an audit has no pull
  // request to open), so the run goes on to its last steps.
  const live = db.runsOf(id).find(r => r.state === 'waiting');
  const last = live ?? db.runsOf(id).filter(r => r.state === 'done').at(-1);
  if (!last) return { added: false, reason: 'no finished run' };
  const steps = db.runSteps(last.id);
  const make = steps.find(s => s.id.endsWith('/make') && s.output && typeof s.output === 'object') ?? steps.find(s => s.output && typeof s.output === 'object' && typeof s.output.result === 'string');
  const out = findings ? { status: 'done', result: make?.output?.result ?? 'findings', findings } : result ? { status: 'done', result } : make?.output;
  const found = findingsOf(out, { loose: true });
  // The step's own output keeps the findings it was given, so the answer files from the question, never from a second reading.
  if (!found.length) return { added: false, reason: 'no findings' };
  const stopped = live && steps.find(s => s.state === 'waiting');
  if (live && (make?.state !== 'done' || !stopped)) return { added: false, reason: 'its audit step has not finished' };
  if (!live && t.stage !== 'done' && t.stage !== 'ready' && t.stage !== 'new') return { added: false, reason: `the ticket is ${t.stage}` };
  const run = live ? live.id : `${id}#picks-${db.now()}`;
  const round = db.tx(() => {
    if (!live) {
      if (t.stage === 'done' && !db.reopenDone(id, tracker)) return null;
      if (!db.startRun({ id: run, ticket: id, job: last.job, lane: last.lane })) return null;
      for (const s of steps) if (s !== make && s.state === 'done') db.setStep(run, s.id, 'done', s.output);
    }
    const r = ask(db, id, pickQuestion(found, { repo: t.repo }));
    db.setStep(run, live ? stopped.id : make?.id ?? `${last.job}/make`, 'waiting', { picks: { round: r, out, ...(live ? { finish: NO_CHANGE } : {}) }, until: question(id, r) });
    if (!live) db.moveRun(run, ['running'], 'waiting', { keepStage: true });
    db.addEntry({ ticket: id, kind: 'note', key: `picks-reopen:${id}`, body: { text: `Taken back for the owner's picks: ${found.length} findings, question round ${r}, run ${run}.` } });
    return r;
  });
  return round == null ? { added: false, reason: 'could not reopen' } : { added: true, round, run, findings: found.length };
}

// Once at engine start: an open pick question asked before findings carried Before and After, with a finding that changes something
// visible and has no pair, is asked again with the pictures. The question closes with a note, and the step that holds it goes back to
// its agent session with the findings held (src/runner.mjs, held): the new list is asked, or the held one when the agent gives none.
// A question no waiting step holds, or one that waits on a repository answer, is left as it is.
export function reaskForPairs(db) {
  if (db.kv('pick-pairs-swept')) return 0;
  let n = 0;
  for (const ticket of db.openQuestionIds()) {
    const q = db.openQuestion(ticket), picks = q?.body?.picks, files = q?.body?.attachments ?? [];
    if (!Array.isArray(picks) || !picks.length) continue;
    const drawnOnly = p => files.find(f => f.hash === p.image)?.type === 'image/svg+xml';
    const lacking = picks.filter(p => !paired({ ...p, pictures: files }) && (seen(p) || (isRef(p.image) && !drawnOnly(p))));
    const holder = db.runsOf(ticket).find(r => r.state === 'waiting' && db.waitingStep(r.id)?.output?.picks?.round === q.round);
    const step = holder && db.waitingStep(holder.id), held = step?.output?.picks;
    if (!lacking.length || !held || held.finish || held.repoAsk) continue;
    const at = step.id.split('/').at(-1);
    const session = db.entries(ticket, 'proof').findLast(x => x.key.startsWith(`proof:${holder.id}:${at}:`))?.body?.sessionId;
    const names = lacking.map(p => p.label ?? p.title ?? p.key);
    db.tx(() => {
      db.addEntry({ ticket, kind: 'note', round: q.round, key: `settled:${ticket}:${q.round}`, body: { text: `Question ${q.round} is asked again with Before and After pictures of ${names.join('; ')}`.slice(0, 1500) } });
      db.addEntry({ ticket, kind: 'instruction', key: `pick-pairs:${holder.id}:${step.id}`, body: {
        text: `${ASK_PAIR(names)} Your list was: ${backList(picks, lacking, { show: ({ key, title, plain, text, detail, done, line, repo }) => ({ key, title, problem: plain ?? text, ...(detail ? { detail } : {}), ...(done ? { done } : {}), ...(line ? { line } : {}), ...(repo ? { repo } : {}) }) })}`,
        note: JSON.stringify({ found: picks, out: held.out ?? {}, shots: files }), ...(typeof session === 'string' && session ? { session } : {}) } });
      db.setStep(holder.id, step.id, 'redo');
    });
    db.refreshStage(ticket);
    n++;
  }
  db.kv('pick-pairs-swept', String(Date.now()));
  return n;
}

// ---- A list that goes back to its agent --------------------------------------------------------------------------------------
// A findings list or a set of choices that goes back (for a picture, a pair, a split) is never cut in the middle: an audit's 13
// findings were once cut inside the eighth, the agent gave back the 9 it could read, and the owner was asked about 9. Only the
// things the send-back names go in the instruction, each whole; the others are named and held as they were given.
const sameAs = x => slug(typeof x === 'string' ? x : x?.key ?? x?.label ?? x?.title);
export function backList(list, needs, { what = 'finding', name = x => x.key, show = x => x } = {}) {
  const need = list.filter(x => needs.includes(x)), rest = list.filter(x => !needs.includes(x));
  const many = n => `${n} ${what}${n === 1 ? '' : 's'}`;
  return `${many(list.length)}. ${need.length === list.length ? 'In full' : `The ${many(need.length)} named above, in full`}: ${JSON.stringify(need.map(show))}.` +
    (rest.length ? ` The engine holds the other ${many(rest.length)} as you gave ${rest.length === 1 ? 'it' : 'them'}: ${rest.map(name).join('; ')}. Give ${rest.length === 1 ? 'it' : 'them'} again unchanged or leave ${rest.length === 1 ? 'it' : 'them'} out: one you leave out is asked as you first gave it. To take one back, name it in "withdrawn": ["<its name here>"].` : '');
}
// The word a send-back for something else (a part not done, a cut finding) gives about the list its result held: no list is sent,
// each finding is named, and the engine keeps them.
export const heldWord = list => `The engine holds the ${list.length} finding${list.length === 1 ? '' : 's'} you gave: ${list.map(f => f.key).join('; ')}. In your next result, give ${list.length === 1 ? 'it' : 'them'} again or leave ${list.length === 1 ? 'it' : 'them'} out: one you leave out is asked as you first gave it. To take one back, name it in "withdrawn": ["<its key here>"].`;
// What the agent takes back by name in its second pass: "withdrawn" on its result (schemas/result.json).
export const withdrawnOf = out => new Set((Array.isArray(out?.withdrawn) ? out.withdrawn : []).map(sameAs).filter(Boolean));
// A set of choices as it goes back: each whole, less a picture given as a data address (as long as the picture itself).
const noData = v => (typeof v === 'string' && v.startsWith('data:') ? '(a data address)' : v);
export const CHOICES = { what: 'choice', name: c => (typeof c === 'string' ? c : c.label),
  show: c => (typeof c === 'string' ? c : { ...c, ...(c.image ? { image: noData(c.image) } : {}), ...(Array.isArray(c.images) ? { images: c.images.map(x => ({ ...x, image: noData(x?.image) })) } : {}) }) };
// The second list matched to the held one by key (a choice by its label): a thing the second list leaves out, and does not
// withdraw, keeps its first form and its place; a new one goes last.
export function keepHeld(held, again, gone = new Set()) {
  const next = new Map(again.map(x => [sameAs(x), x])), first = new Set(held.map(sameAs));
  const kept = held.filter(x => !next.has(sameAs(x)) && !gone.has(sameAs(x)));
  const list = [...held.filter(x => !gone.has(sameAs(x))).map(x => next.get(sameAs(x)) ?? x), ...again.filter(x => !first.has(sameAs(x)) && !gone.has(sameAs(x)))];
  return { list, kept, withdrawn: held.filter(x => gone.has(sameAs(x))) };
}
