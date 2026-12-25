// FILING: how an outcome files new work (owner, 2026-12-09). The shape is decided by the outcome review's own agent session, never
// by the engine: a single outcome, a compound outcome (an outcome whose children are outcomes), or plain children, nested as deep
// as fits. The engine gives that session its context (the `outcome.filing` step: the filing preferences that apply, the open
// outcomes it may extend, the configured repos, the owner's picked findings), and then only validates the plan the session returns
// (schemas/plan.json, the reuse rules below) and executes it through fileOutcome (src/outcome-file.mjs).
//  - Preferences are data: `filing.preferences` in the config (an ordered list of short rules, each optionally scoped by `source`,
//    `workstream` or `lane`, and optionally carrying a `shape` hint the deterministic fallback reads).
//  - Reuse is judgement, not a title match: the engine lists the open outcome heads of the workstream (the parent's subtree first,
//    then the rest of its tree, then its lane), ranked by token overlap, the top few; the agent may name one to extend. A reuse that
//    is not on that list, is closed or unknown, or is the source's own ancestor is refused and the node is filed new.
//  - An invalid plan goes back to the same review step once (a re-ask); after that the deterministic fallback files the request.
import { validate } from './schema.mjs';
import { isGate } from './router.mjs';
import { ended, hasReview } from './board-facts.mjs';
import { doneWhenDetail, deriveKey, titleKeys } from './stage.mjs';
import { readAfter, afterFault } from './after.mjs';
import { proofsFaults, reasonsFaults } from './proof-write.mjs';

export const AUDIT_PREFERENCE = {
  source: 'audit-pick', shape: 'per-repo',
  rule: "Audit picks (the owner's pick is his approval: the tickets start). When the config names a compound fix outcome (`filing.compound`), file into it: never a new top outcome; a repository that has a child outcome under it gets the tickets there, a new repository gets a new child \"Fix <Repo> findings\". Otherwise, when the outcome that holds the audit has a Done-when line the pick serves (the pick names it), file the picked findings as tickets under that outcome, on that line: never a root outcome beside it. Each fix waits on the audit it came from while that audit is open, and a fix that changes the same files as an earlier pick waits on that fix. A pick already filed under the outcome (a ticket lists its keys in `covers`) is not filed again. When the pick names no line, file them as tickets under that outcome too, on its line about fixing (the engine adds it when there is none, and opens a done outcome again): never a new outcome titled for the findings of an existing one. Only an audit round \"<Repo> Audit (<date>)\" keeps its fixes in one outcome \"<Repo> Fixes (<date>)\" inside the round. Later picks of the same round extend that outcome (set `reuse` to it, it is in `candidates`).",
};
// The consolidation rules (owner, 2026-12-09), ported from the triage and audit runbooks: a picked finding is not always one ticket.
export const CONSOLIDATION_PREFERENCES = [
  { source: 'audit-pick', rule: 'Consolidate picks: merge picked findings that share a root cause, a file or a fix into one ticket, and list the picked keys it covers in `covers`. Prefer few, larger tickets: one per repository per root cause, with stages inside one ticket rather than many small tickets. Split only when the work lands in two repositories, one ticket per repository. There is no cap on merges.' },
  { rule: 'Never file what an open ticket already covers: check `candidates` and `open` (the open tickets of this outcome\'s tree). Attach the work to that ticket (reuse it when it is an outcome) or leave the finding out, and say so in `skipped` (key, why, and the ticket). The same root cause as an open ticket is a duplicate: it is not filed.' },
  { rule: 'An open choice of the owner is a question, not a ticket: put it in `ask` (text, suggestion, evidence, and the finding keys it covers) and file nothing for it. A piece that waits for his answer is not filed.' },
];
export const DEFAULT_PREFERENCES = [AUDIT_PREFERENCE, ...CONSOLIDATION_PREFERENCES];
export const CANDIDATES = 10;
export const MAX_DEPTH = 4;
export const MAX_NODES = 60;

const text = x => String(x ?? '').trim();
export const norm = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// A filed title is a readable sentence, never a key: a slug (`make-the-version-check`) reads as words, and the first letter is a capital.
export function readable(title) {
  let t = text(title);
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(t)) t = t.replace(/[-_]+/g, ' ');
  return t.charAt(0).toUpperCase() + t.slice(1);
}
const slug = s => norm(s).split(' ').slice(0, 8).join('-') || 'x';
const STOP = new Set(['the', 'and', 'for', 'that', 'this', 'with', 'from', 'are', 'was', 'not', 'has', 'have', 'into', 'its', 'when', 'each', 'every', 'all', 'any', 'one']);
const words = s => new Set(norm(s).split(' ').filter(w => w.length > 2 && !STOP.has(w)));
const goalOf = body => String(body ?? '').split(/\n\s*#*\s*(?:done when|kept true when)\b/i)[0].trim();

export const rootOf = (db, id) => { let t = db.ticket(id), n = 0; while (t?.parent && n++ < 50) t = db.ticket(t.parent) ?? { id: t.parent }; return t?.id ?? id; };
export function ancestorsOf(db, id) {
  const out = []; let t = db.ticket(id), n = 0;
  while (t?.parent && n++ < 50) { out.push(t.parent); t = db.ticket(t.parent); }
  return out;
}

// ---- Preferences -------------------------------------------------------------------------------------------------------
// The rules that apply to a request: those with no scope, or whose scope (source kind, workstream, lane) matches, in the order the
// config lists them. kinds: the source kinds in play ('review', 'audit-pick').
export function preferencesFor(rules, db, ticket, kinds = ['review']) {
  const list = Array.isArray(rules?.filing?.preferences) ? rules.filing.preferences : DEFAULT_PREFERENCES;
  const root = ticket ? rootOf(db, ticket.id) : null;
  return list.map(p => (typeof p === 'string' ? { rule: p } : p)).filter(p =>
    (!p.source || kinds.includes(p.source)) && (!p.workstream || [root, ticket?.id, ticket?.outcome].includes(p.workstream)) && (!p.lane || p.lane === ticket?.lane));
}

// ---- Reuse candidates --------------------------------------------------------------------------------------------------
const isHead = (db, t, parentJob) => !isGate(t) && (t.job === parentJob || db.children(t.id).some(c => !isGate(c)));
const open = t => !ended(t);

// The open outcome heads a new outcome under `parent` might extend: the parent's subtree first, then the rest of its tree, then
// the heads that share its lane. Ranked by how many words their title, goal and Done-when lines share with the request, and by the
// repo. Never the parent or its ancestors (extending the outcome that holds the work would loop). hint: { title, goal, lines, repo }.
export function candidatesFor(db, parent, hint = {}, { parentJob = 'review', limit = CANDIDATES } = {}) {
  const p = db.ticket(parent);
  const root = rootOf(db, parent);
  const skip = new Set([parent, ...ancestorsOf(db, parent)]);
  const under = new Set(); // the parent's subtree
  const walk = id => { for (const c of db.children(id)) if (!under.has(c.id)) { under.add(c.id); walk(c.id); } };
  walk(parent);
  const want = words([hint.title, hint.goal, ...(hint.lines ?? [])].join(' '));
  const out = [];
  for (const t of db.tickets()) {
    if (skip.has(t.id) || !open(t) || !isHead(db, t, parentJob)) continue;
    const tier = under.has(t.id) ? 0 : rootOf(db, t.id) === root ? 1 : p?.lane && t.lane === p.lane ? 2 : null;
    if (tier === null) continue;
    const lines = db.lines(t.id).map(l => l.text);
    const have = words([t.title, goalOf(t.body), ...lines].join(' '));
    let score = 0; for (const w of want) if (have.has(w)) score++;
    if (hint.repo && t.repo === hint.repo) score += 2;
    out.push({ id: t.id, title: t.title ?? t.id, goal: goalOf(t.body).slice(0, 600), lines, repo: t.repo ?? null, tier, score });
  }
  return out.sort((a, b) => a.tier - b.tier || b.score - a.score || (a.id < b.id ? -1 : 1)).slice(0, limit);
}

// Why a reuse choice is refused, or null when it stands. allowed: the ids the agent was shown.
export function reuseRefusal(db, id, { allowed, skip = [] } = {}) {
  const t = db.ticket(id);
  if (!t) return `${id} is not a known ticket`;
  if (!open(t)) return `${id} is closed`;
  if (skip.includes(id)) return `${id} is the source outcome or one of its ancestors`;
  if (allowed && !allowed.has(id)) return `${id} is not in the candidate list`;
  return null;
}

// ---- The plan ----------------------------------------------------------------------------------------------------------
// Schema, then the rules a schema cannot say: depth, size, one key per sibling, `needs` naming earlier siblings, a root that
// holds children. Returns { errors: [text] }.
// A head's Done-when line is what the owner reads on the card (owner, 2026-12-12: "why is the done when lines copy still so
// garbage"): a short plain title, then at most one sentence of detail after a line break. A check (a command, a path, a URL, a
// count to match) belongs in a ticket's `done`, never in a head's line.
export const LINE_WORDS = 8;
const CODE = /`|https?:\/\/|\b(?:curl|grep|npx|shasum|jq)\b|\s--?[a-z][\w-]*\b|(?:^|\s)(?:[\w.-]+\/)+[\w.-]+/i;
export function lineFault(l) {
  const [title = '', ...rest] = String(l ?? '').split('\n'), t = title.replace(/\s*\[[a-z0-9][a-z0-9-]*\]\s*$/, '').trim(), detail = rest.join(' ').trim(); // a line's own [key] is no word
  const words = t.split(/\s+/).filter(Boolean).length;
  if (words > LINE_WORDS) return `the line title "${t.slice(0, 60)}" has ${words} words; give a short plain title of at most ${LINE_WORDS} words (2 to 5 is best), then a line break and one sentence of detail`;
  if (CODE.test(t) || CODE.test(detail)) return `the line "${t.slice(0, 60)}" holds a command, path, URL or file name; say in plain words what the owner sees, and put the check in a ticket's \`done\``;
  return null;
}

// machines (optional, the config's filing.machines): the machines a typed proof may be read on (src/proof-write.mjs proofsFaults).
export function planErrors(plan, { root = true, machines, repoInfo } = {}) {
  const errors = validate('plan', plan).map(e => `${e.path}: ${e.message}`);
  if (errors.length) return errors;
  let n = 0;
  const walk = (node, depth, at) => {
    if (++n > MAX_NODES) { errors.push(`more than ${MAX_NODES} nodes`); return; }
    if (depth > MAX_DEPTH) { errors.push(`${at}: deeper than ${MAX_DEPTH} levels`); return; }
    const seen = new Set();
    for (const [i, c] of (node.children ?? []).entries()) {
      const k = c.key ?? `c${i}`;
      if (seen.has(k)) errors.push(`${at}.children[${i}]: key ${k} is used twice among siblings`);
      for (const need of c.needs ?? []) if (!seen.has(need)) errors.push(`${at}.children[${i}]: needs ${need}, which is not an earlier sibling`);
      seen.add(k);
      walk(c, depth + 1, `${at}.children[${i}]`);
    }
    if (node.children?.length === 0) errors.push(`${at}: children is empty`);
    if (node.children?.length) for (const [i, l] of (node.lines ?? []).entries()) { const why = lineFault(l); if (why) errors.push(`${at}.lines[${i}]: ${why}`); }
    // A head's typed proofs ({ line: the 1-based number in its lines, proof }) meet the one proof writer's check (src/proof-write.mjs),
    // so a filing with a bad one stops before any write and names the fault.
    if (node.proofs?.length) {
      if (!node.children?.length) errors.push(`${at}: proofs are given on an outcome head (a node with children), never on a ticket`);
      else for (const f of proofsFaults(node.proofs, (node.lines ?? []).length || 1, { machines, repoInfo, standard: true })) errors.push(`${at}.${f}`);
    }
    // A head's reasons ({ line, reason }) meet the same check as the filing door's. A line with neither a proof nor a reason is filed
    // all the same (no weekly round stops); the receipt on the outcome names it (src/outcome-file.mjs).
    if (node.reasons?.length) {
      if (!node.children?.length) errors.push(`${at}: reasons are given on an outcome head (a node with children), never on a ticket`);
      else for (const f of reasonsFaults(node.reasons, (node.lines ?? []).length || 1)) errors.push(`${at}.${f}`);
    }
    // A new head's After rows name its own lines by key, with no ring (an added line on a reused outcome may name a line it already has).
    if (node.children?.length && !node.reuse) for (const f of afterFaults(node.lines ?? [])) errors.push(`${at}.lines[${f.i}]: the After row cannot stand: ${f.why}`);
  };
  if (root && !plan.children?.length) errors.push('$: the plan has no children');
  walk(plan, 1, '$');
  return errors;
}

// The After rows of a head's plan lines that cannot stand: { i, why }. Each line's key is its own `[key]`, else the one the engine
// will stamp from its first words (src/stage.mjs stampKeys), so a row may name either.
export function afterFaults(lines) {
  const own = lines.map(l => titleKeys(String(l ?? '').split('\n')[0]).at(-1) ?? null), taken = new Set(own.filter(Boolean));
  const keyed = lines.map((l, i) => {
    const key = own[i] ?? deriveKey(String(l ?? '').split('\n')[0].replace(/\s*\[[^\]]*\]\s*$/, ''), taken);
    taken.add(key);
    const a = readAfter(String(l ?? ''));
    return { line: i + 1, key, after: a.reason ? null : a.after.length ? a.after : null, reason: a.reason };
  });
  return keyed.flatMap((l, i) => (l.reason ? [{ i, why: l.reason }] : l.after ? [afterFault(keyed.map(x => (x.line === l.line ? { ...x, after: null } : x)), l.line, l.after)].filter(Boolean).map(why => ({ i, why })) : []));
}

export const planLeaves = node => (node.children?.length ? node.children.flatMap(planLeaves) : [node]);

// ---- The deterministic fallback ----------------------------------------------------------------------------------------
const shapeOf = prefs => prefs.find(p => p.shape)?.shape ?? 'single';

// The file paths a finding's evidence names (a path with a slash, or a name with a known extension), lowercased.
const PATH = /(?:[\w.-]+\/)+[\w.-]+|[\w-]+\.(?:mjs|cjs|js|jsx|ts|tsx|json|md|yml|yaml|swift|py|sh|css|html|toml|lock)\b/gi;
export const pathsOf = body => {
  const t = String(body ?? '');
  const e = /evidence:\s*([\s\S]*)$/i.exec(t);
  return [...new Set(((e ? e[1] : t).match(PATH) ?? []).map(x => x.toLowerCase().replace(/[:.,;]+$/, '').replace(/:\d+$/, '')))];
};

// The deterministic merge: picked findings of the same repository that name a file path in common become one ticket. (The review
// agent also merges by root cause or by fix; the fallback can only see paths.) Returns [{ ...first, covers: [keys], parts: [findings] }].
export function mergeFindings(findings) {
  const groups = [];
  for (const f of findings) {
    const paths = pathsOf(f.body);
    const g = groups.find(x => (x.repo ?? null) === (f.repo ?? null) && paths.some(p => x.paths.has(p)));
    if (g) { g.parts.push(f); paths.forEach(p => g.paths.add(p)); }
    else groups.push({ repo: f.repo ?? null, paths: new Set(paths), parts: [f] });
  }
  return groups.map(g => {
    const [first] = g.parts;
    if (g.parts.length === 1) return { ...first, covers: [first.key], parts: g.parts };
    const done = [...new Set(g.parts.flatMap(p => p.done ?? []))];
    return { key: first.key, title: first.title, repo: first.repo, ...(done.length ? { done } : {}), covers: g.parts.map(p => p.key), parts: g.parts,
      body: `${g.parts.length} picked findings share a file, so they are one ticket:\n${g.parts.map(p => `- ${p.title}: ${p.body}`).join('\n')}` };
  });
}

// The plan for picked findings when the review gave none, or an invalid one. findings: [{ key, title, body, done, repo, line }].
// Findings of one repository that name the same file are one ticket (mergeFindings), and each ticket records the picked keys it covers.
// per-repo (the audit-pick preference): one outcome per repository holding its findings, all in one compound outcome named for
// the audit. One repository needs no wrapper: that outcome is the compound one.
// The source outcome in short, for the title of the fix outcome: "Parent: run the full weekly audit again on every repository" reads
// "the full weekly audit again". The review's own agent may give a better one; this is the fallback.
export function shortOf(title) {
  let t = text(title).replace(/^parent:\s*/i, '').replace(/^(?:run|do|make|file)\s+/i, '');
  t = t.split(/\s+(?:on|for|in|across|every|each|of all)\s+/i)[0].trim();
  return (t || text(title)).slice(0, 80);
}
export const FIX_TOP = /^fix the findings of |\sFixes \(/i;
// The fix outcome's title (owner, 2026-12-12): a round "Widgetry Audit (Dec 12)" gets "Widgetry Fixes (Dec 12)". Any other source
// keeps "Fix the findings of <short>".
export function fixTitle(source) {
  const t = text(source).replace(/\s*\[[^\]]*\]\s*$/, '').trim();
  const m = t.match(/^(.+?) Audit \(([^)]+)\)$/);
  if (m) return `${m[1]} Fixes (${m[2]})`;
  return `Fix the findings of ${shortOf(t)}`;
}
const display = (repo, names) => names?.[repo] ?? (repo ? repo.charAt(0).toUpperCase() + repo.slice(1) : null);
// A repository's display name as its audit ticket names it: the words before the first colon of the audit's title.
export function namesOf(picks) {
  const out = {};
  for (const p of picks ?? []) { const n = text(p.title).split(':')[0].trim(); if (p.repo && n && n !== text(p.title)) out[p.repo] = n; }
  return out;
}

// per-repo (the audit-pick preference): the owner's picked fixes, filed as one top outcome "Fix the findings of <source in short>" with
// one child outcome per repository, "Fix <Repo> findings" (owner, 2026-12-09). Findings with no repository at all stay flat under the top.
export function picksPlan({ auditTitle, sourceTitle = null, findings, prefs = DEFAULT_PREFERENCES, why = null, names = null }) {
  const title = fixTitle(sourceTitle ?? auditTitle);
  const merged = mergeFindings(findings);
  const n = findings.length;
  const goal = why ?? `The owner picked ${n} finding${n === 1 ? '' : 's'} of ${auditTitle} to fix. Each ticket below fixes one or more of them; this outcome is done when every one is fixed.`;
  const leaf = (f, i) => ({ key: f.key, title: f.title, body: f.body ?? '', ...(f.done?.length ? { done: f.done } : {}), ...(f.repo ? { repo: f.repo } : {}), covers: f.covers, line: 1 });
  const repos = [...new Set(merged.map(f => f.repo ?? null))];
  // A round of one repository needs no repository layer: "Widgetry Fixes (Dec 12)" holds its tickets itself.
  const round = / Fixes \(/.test(title) && repos.length === 1;
  if (round || shapeOf(prefs) !== 'per-repo' || repos.every(r => r === null)) return { title, goal, lines: [round ? 'Picked findings fixed\nEvery finding you picked from this round is fixed and merged.' : 'Every picked finding is fixed'], ...(round && repos[0] ? { repo: repos[0] } : {}), covers: findings.map(f => f.key), children: merged.map(leaf) };
  const groups = repos.map(repo => ({ repo, items: merged.filter(f => (f.repo ?? null) === repo) }));
  return { title, goal, lines: groups.map(g => `Every picked finding in ${display(g.repo, names) ?? 'the audited repository'} is fixed`), covers: findings.map(f => f.key),
    children: groups.map((g, gi) => ({ key: `repo-${slug(g.repo ?? 'none')}`, title: g.repo ? `Fix ${display(g.repo, names)} findings` : `Fix ${shortOf(auditTitle)} findings`, goal: `The picked findings of ${auditTitle} that belong to ${display(g.repo, names) ?? 'the audited repository'}. This outcome is done when every one is fixed.`,
      lines: [`Every picked finding in ${display(g.repo, names) ?? 'the audited repository'} is fixed`], ...(g.repo ? { repo: g.repo } : {}), line: gi + 1, children: g.items.map(leaf) })) };
}

// A plan the review's agent made for picks gets the same names (owner, 2026-12-09): the top head "Fix the findings of ...", every
// head that has a repository "Fix <Repo> findings". Only titles change.
export function namePicksPlan(plan, { sourceTitle, names = null }) {
  // A round's fix outcome is always "<Repo> Fixes (<date>)", whatever the agent called it.
  const want = fixTitle(sourceTitle);
  const top = / Fixes \(/.test(want) ? want : FIX_TOP.test(text(plan.title)) ? plan.title : want;
  const kids = (plan.children ?? []).map(c => (Array.isArray(c.children) && c.children.length && c.repo ? { ...c, title: `Fix ${display(c.repo, names)} findings` } : c));
  return { ...plan, title: top, children: kids };
}

// Where the owner's picks are filed (owner ruling, 2026-12-09): into the ONE compound fix outcome the config names (`filing.compound`),
// never a new top outcome per audit. A source that `filing.apart` names (or any ticket under it) keeps a fix outcome of its own,
// under that title, and never feeds the compound (owner, 2026-12-09: the CI audit, the full audit and the design reviews each get their own).
// Any other source takes them as tickets under itself, on the line they serve (owner, 2026-12-12: "should have been filed not at the
// root, should have been filed intelligently by the filer in the correct blocking order"): { under, line, reopen }.
export function picksTarget(rules, db, source, picks = []) {
  for (let at = source, n = 0; at && n < 8; at = db.ticket(at)?.parent, n++) {
    const title = rules?.filing?.apart?.[at];
    if (title) return { into: db.tickets().find(t => open(t) && t.title?.endsWith(title))?.id ?? null, beside: true, title };
  }
  const id = rules?.filing?.compound, t = id ? db.ticket(id) : null;
  if (t && open(t)) return { into: id, beside: false };
  // An audit round keeps its fixes in its own outcome "<Repo> Fixes (<date>)" inside the round, on its fix line (owner, 2026-12-12).
  // `inside` asks the caller for that line. Only a closed round gets it beside it.
  const src = db.ticket(source);
  if (/ Fixes \(/.test(fixTitle(src?.title))) {
    const line = pickLine(db, source, picks);
    if (line) return { into: null, beside: false, under: source, line };
    if (open(src)) return { into: fixOutcomeFor(db, source), beside: false, inside: true };
    return { into: fixOutcomeFor(db, source), beside: true };
  }
  // Any other outcome takes its review's findings as tickets under itself, on the line they serve (null: the caller gives its fix
  // line), and a done one opens again: never a new "Fix the findings of ..." outcome (two were folded back by hand, 2026-12-12).
  return { into: null, beside: false, under: source, line: pickLine(db, source, picks, { closed: true }), reopen: !open(src) };
}

// The ticket that takes the picks when they go under the holder of the audit: the holder when it is an open outcome, or a done one,
// which opens again (owner, 2026-12-12); else the nearest open outcome above it (moved: the holder's lines are not its lines). A
// holder that is no outcome, or a stopped one, never takes them: a child under a closed work ticket sat in a group with no head and
// held back every new filing of its work stream. No open outcome above: { refused: why }.
export function picksHolder(db, holder, { parentJob = 'review' } = {}) {
  const t = db.ticket(holder), outcome = x => hasReview(x, parentJob);
  if (outcome(t) && open(t)) return { id: holder };
  if (outcome(t) && t.stage === 'done') return { id: holder, reopen: true };
  const up = ancestorsOf(db, holder).find(id => outcome(db.ticket(id)) && open(db.ticket(id)));
  if (up) return { id: up, moved: true };
  const what = !t ? 'is unknown' : outcome(t) ? 'is a stopped outcome' : `is no outcome${open(t) ? '' : ' and is closed'}`;
  return { refused: `the picks were not filed: ${holder}, which holds the audit, ${what}, and no open outcome is above it` };
}

// The Done-when line of the holder the picks serve: the first pick whose recorded line (its finding's line, else the audit's own)
// is on the open holder (closed: a done one too, which the filing opens again). None: no outcome serves the picks.
export function pickLine(db, holder, picks, { closed = false } = {}) {
  const t = db.ticket(holder);
  if (!t || (!closed && !open(t))) return null;
  const n = db.lines(holder).length || doneWhenDetail(t.body).length;
  return (picks ?? []).map(p => p?.line).find(x => Number.isInteger(x) && x >= 1 && x <= n) ?? null;
}

// The picked finding keys already filed in the holder's tree: each ticket's `covers` entry, with the audit it came from.
export function filedKeys(db, holder) {
  const out = [];
  const walk = (id, depth) => { if (depth > MAX_DEPTH + 2) return; for (const c of db.children(id)) {
    for (const e of db.entries(c.id, 'covers')) for (const key of e.body?.keys ?? []) out.push({ key, source: e.body?.source ?? null, id: c.id });
    walk(c.id, depth + 1); } };
  walk(holder, 0);
  return out;
}
// Is this key of this audit filed? A covers entry of the same audit, or of the holder itself (a review's own ticket), counts.
export const isFiled = (filed, key, audit, holder) => filed.some(f => f.key === key && [audit, holder, null].includes(f.source));

// The outcome an earlier filing from this source made beside it, still open: later picks extend it, found by the stored need link
// from the source, never by title.
export function fixOutcomeFor(db, source) {
  const t = db.ticket(source);
  if (!t) return null;
  for (const e of db.entries(source, 'need')) {
    const id = e.body?.outcome, o = id ? db.ticket(id) : null;
    if (o && open(o) && ((o.parent ?? null) === source || (o.parent ?? null) === (t.parent ?? null)) && id !== source) return id;
  }
  return null;
}

// A review's `files` item that cannot stand as written (an invalid plan after the re-ask, or a request with no plan): one outcome
// holding what the item names. Leaves of whatever tree it gave are kept (their titles, bodies, done lines, repos); with none, the
// request itself is the one child.
export function itemPlan(item) {
  const o = item && typeof item === 'object' ? item : {};
  const leaves = (Array.isArray(o.children) ? o.children : []).flatMap(function walk(c) { return c && typeof c === 'object' ? (Array.isArray(c.children) && c.children.length ? c.children.flatMap(walk) : text(c.title) ? [c] : []) : []; });
  const title = text(o.title) || text(o.request).split('\n')[0].slice(0, 200) || 'New outcome';
  const goal = text(o.goal ?? o.why ?? o.request);
  const kids = leaves.length ? leaves.map((c, i) => ({ key: `c${i}`, title: text(c.title).slice(0, 300), body: text(c.body), ...(Array.isArray(c.done) && c.done.length ? { done: c.done.map(text).filter(Boolean) } : {}), ...(text(c.repo) ? { repo: text(c.repo) } : {}), line: 1 }))
    : [{ key: 'c0', title: title.slice(0, 300), body: goal, line: 1 }];
  return { title: title.slice(0, 300), goal, lines: [title.slice(0, 300)], ...(Number.isInteger(o.line) && o.line >= 1 ? { line: o.line } : {}), children: kids };
}

// ---- Picks the owner approved ------------------------------------------------------------------------------------------
// An approved audit pick is a `pick` entry on the audit ticket: the findings, the owner's answer, and where it was asked. It waits
// for the outcome review of the outcome that holds the audit, which decides the shape. A `need` entry on the audit ticket with the
// same round marks it filed (fileOutcome writes it).
export const pickNeedKey = (ticket, round) => `need:pick:${ticket}:${round}`;
// A pick is filed when its need record holds the plan it was filed by. A record with no plan was written for a pick that never got a
// ticket (OSS-1824, 2026-12-09: only the first answered audit was filed); it is filed again and recorded under the ':again' key.
export const pickFiled = (db, ticket, round) => db.entries(ticket, 'need').some(n => (n.key === pickNeedKey(ticket, round) && n.body?.plan) || n.key === `${pickNeedKey(ticket, round)}:again`);

export function pendingPicks(db, outcome) {
  const out = [];
  const walk = id => { for (const c of db.children(id)) { walk(c.id); for (const e of db.entries(c.id, 'pick')) if (!pickFiled(db, c.id, e.body.round)) out.push(e.body); } };
  walk(outcome);
  return out;
}

// The open tickets of the outcome's tree (work and heads), so the agent can leave out a finding one of them already names.
export function openTickets(db, ticket, limit = 80) {
  const root = rootOf(db, ticket.id);
  const skip = new Set([ticket.id, ...ancestorsOf(db, ticket.id)]);
  return db.tickets().filter(t => !skip.has(t.id) && !isGate(t) && open(t) && rootOf(db, t.id) === root && !db.entries(t.id, 'pick').length)
    .slice(0, limit).map(t => ({ id: t.id, title: t.title ?? t.id, repo: t.repo ?? null, head: db.children(t.id).some(c => !isGate(c)), brief: goalOf(t.body).slice(0, 240) }));
}

// The open top outcomes of this ticket's work stream in board order (the graph's order): what a new outcome may wait on (`after`).
export function queueOf(db, ticket, limit = 40) {
  const lane = db.ticket(rootOf(db, ticket.id))?.lane ?? ticket.lane ?? null;
  const order = new Map(db.outcomes().map(o => [o.id, o.order]));
  return db.tickets().filter(t => !t.parent && !isGate(t) && open(t) && (t.lane ?? null) === lane && db.children(t.id).some(c => !isGate(c)))
    .sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity))
    .slice(0, limit).map(t => ({ id: t.id, title: t.title ?? t.id, repo: t.repo ?? null, order: order.get(t.id) ?? null, brief: goalOf(t.body).slice(0, 240), lines: db.lines(t.id).map(l => l.text.slice(0, 160)) }));
}

// What the review's agent sees (the `outcome.filing` step's output): everything it needs to decide a shape, nothing it must guess.
export function filingContext(db, rules, ticket, { parentJob = 'review' } = {}) {
  const picks = pendingPicks(db, ticket.id);
  const kinds = ['review', ...(picks.length ? ['audit-pick'] : [])];
  const fs = picks.flatMap(p => p.findings);
  const hint = { title: [ticket.title, ...fs.map(f => f.title)].join(' '), goal: [goalOf(ticket.body), ...fs.map(f => f.body)].join(' '), lines: db.lines(ticket.id).map(l => l.text), repo: ticket.repo };
  return { open: openTickets(db, ticket), queue: queueOf(db, ticket), preferences: preferencesFor(rules, db, ticket, kinds).map(({ rule, source, shape }) => ({ rule, ...(source ? { source } : {}), ...(shape ? { shape } : {}) })),
    repos: rules?.repos ?? [], candidates: candidatesFor(db, ticket.id, hint, { parentJob }), picks };
}

// The finding keys a plan accounts for: covered by a ticket, skipped, or asked about.
export function accountedKeys(plan) {
  const keys = new Set();
  const walk = n => { (n.covers ?? []).forEach(k => keys.add(k)); (n.skipped ?? []).forEach(x => keys.add(x.key)); (n.ask?.covers ?? []).forEach(k => keys.add(k)); (n.children ?? []).forEach(walk); };
  walk(plan);
  return keys;
}
export const usesCovers = plan => accountedKeys(plan).size > 0;

// ---- The filing-only run ------------------------------------------------------------------------------------------------
// An answered audit pick must not wait for the outcome that holds the audit to finish its review (siblings may stay open for days).
// The controller starts a run of the job `filing` on the holding outcome (the audit's parent) whenever picks wait: it reads the
// filing context, the review's agent decides the shape, and `outcome.apply` files it. It never judges lines and never closes the
// outcome. One run at a time for an outcome; the batch is the picks waiting when its context is read, so a pick answered while it
// runs goes in the next run.
export const FILING_JOB = 'filing';
export const FILING_RUNBOOK = { id: FILING_JOB, description: 'File the owner\'s approved audit picks under the outcome that holds the audit, without judging or closing the outcome.',
  steps: [
    { id: 'filing', label: "Reading the owner's picks", kind: 'code', run: 'outcome.filing', with: { only: true } },
    { id: 'review', label: 'Deciding how to file the picks', kind: 'agent', index: 'index/review.md', retries: 1 },
    { id: 'apply', label: 'Filing the picks', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };

// The outcomes that hold an audit with picks waiting: Map(holder id -> [pick entries' bodies]).
export function pendingByHolder(db) {
  const out = new Map();
  for (const e of db.keyed('picked:')) {
    const b = e.body;
    if (!b?.ticket || pickFiled(db, b.ticket, b.round)) continue;
    const holder = db.ticket(b.ticket)?.parent;
    if (!holder || !db.ticket(holder)) continue;
    if (!out.has(holder)) out.set(holder, []);
    out.get(holder).push(b);
  }
  return out;
}

// ---- A picked finding is filed once, with its repository and its full text ---------------------------------------------------
// The picked findings a ticket of the board already covers, key to ticket id (any depth, beside or under a holder): a pick the plan or the
// fallback filed is never filed again by the other.
export function coveredKeys(db) {
  const keys = new Map();
  for (const t of db.tickets()) for (const e of db.entries(t.id, 'covers')) for (const k of e.body?.keys ?? []) if (!keys.has(String(k))) keys.set(String(k), t.id);
  return keys;
}
// A plan for picked findings, made whole from the picks it covers: a ticket with no repository takes the one repository its picks
// name (when they agree), and its body and Done-when keep each pick's text (impact, fix and evidence) and its done lines.
export function wholePlan(plan, findings) {
  const by = new Map(findings.map(f => [String(f.key), f]));
  const walk = n => {
    const got = (n.covers ?? []).map(k => by.get(String(k))).filter(Boolean);
    const out = { ...n };
    if (!out.repo) { const repos = [...new Set(got.map(f => f.repo).filter(Boolean))]; if (repos.length === 1) out.repo = repos[0]; }
    if (Array.isArray(n.children) && n.children.length) { out.children = n.children.map(walk); return out; }
    if (got.length) {
      const body = text(out.body);
      const more = got.map(f => text(f.body)).filter(t => t && !body.includes(t));
      if (more.length) out.body = [body, ...more].filter(Boolean).join('\n\n');
      if (!out.done?.length) { const done = [...new Set(got.flatMap(f => f.done ?? []))]; if (done.length) out.done = done; }
    }
    return out;
  };
  return walk(plan);
}
