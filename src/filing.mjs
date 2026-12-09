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
import { isGate, settled } from './router.mjs';
import { doneWhenDetail } from './stage.mjs';

export const AUDIT_PREFERENCE = {
  source: 'audit-pick', shape: 'per-repo',
  rule: "Audit picks: file one outcome per repository holding that repository's picked findings as its children, all wrapped in one compound outcome named for the audit, under the audit's conductor.",
};
export const DEFAULT_PREFERENCES = [AUDIT_PREFERENCE];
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
const open = t => !!t && !settled(t) && t.intent !== 'closed' && t.stage !== 'done';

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
export function planErrors(plan, { root = true } = {}) {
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
  };
  if (root && !plan.children?.length) errors.push('$: the plan has no children');
  walk(plan, 1, '$');
  return errors;
}

export const planLeaves = node => (node.children?.length ? node.children.flatMap(planLeaves) : [node]);

// ---- The deterministic fallback ----------------------------------------------------------------------------------------
const shapeOf = prefs => prefs.find(p => p.shape)?.shape ?? 'single';

// The plan for picked findings when the review gave none, or an invalid one. findings: [{ key, title, body, done, repo, line }].
// per-repo (the audit-pick preference): one outcome per repository holding its findings, all in one compound outcome named for
// the audit. One repository needs no wrapper: that outcome is the compound one.
export function picksPlan({ auditTitle, findings, prefs = DEFAULT_PREFERENCES, why = null }) {
  const title = `Fix what the audit found: ${auditTitle}`;
  const n = findings.length;
  const goal = why ?? `The owner picked ${n} finding${n === 1 ? '' : 's'} of ${auditTitle} to fix. Each is one ticket below; this outcome is done when every one is fixed.`;
  const leaf = (f, i) => ({ key: f.key, title: f.title, body: f.body ?? '', ...(f.done?.length ? { done: f.done } : {}), ...(f.repo ? { repo: f.repo } : {}), line: i + 1 });
  const repos = [...new Set(findings.map(f => f.repo ?? null))];
  if (shapeOf(prefs) !== 'per-repo' || repos.length < 2) return { title, goal, lines: findings.map(f => `Fixed: ${f.title}`), children: findings.map(leaf) };
  const groups = repos.map(repo => ({ repo, items: findings.filter(f => (f.repo ?? null) === repo) }));
  return { title, goal, lines: groups.map(g => `Every picked finding in ${g.repo ?? 'the audited repository'} is fixed`),
    children: groups.map((g, gi) => ({ key: `repo-${slug(g.repo ?? 'none')}`, title: `Fix what the audit found in ${g.repo ?? auditTitle}`, goal: `The picked findings of ${auditTitle} that belong to ${g.repo ?? 'the audited repository'}. This outcome is done when every one is fixed.`,
      lines: g.items.map(f => `Fixed: ${f.title}`), ...(g.repo ? { repo: g.repo } : {}), line: gi + 1, children: g.items.map(leaf) })) };
}

// A review's `files` item that cannot stand as written (an invalid plan after the re-ask, or a request with no plan): one outcome
// holding what the item names. Leaves of whatever tree it gave are kept (their titles, bodies, done lines, repos); with none, the
// request itself is the one child.
export function itemPlan(item) {
  const o = item && typeof item === 'object' ? item : {};
  const leaves = (Array.isArray(o.children) ? o.children : []).flatMap(function walk(c) { return c && typeof c === 'object' ? (Array.isArray(c.children) && c.children.length ? c.children.flatMap(walk) : text(c.title) ? [c] : []) : []; });
  const title = text(o.title) || text(o.request).split('\n')[0].slice(0, 200) || 'New outcome';
  const goal = text(o.goal ?? o.why ?? o.request);
  const kids = leaves.length ? leaves.map((c, i) => ({ key: `c${i}`, title: text(c.title).slice(0, 300), body: text(c.body), ...(Array.isArray(c.done) && c.done.length ? { done: c.done.map(text).filter(Boolean) } : {}), ...(text(c.repo) ? { repo: text(c.repo) } : {}), line: i + 1 }))
    : [{ key: 'c0', title: title.slice(0, 300), body: goal, line: 1 }];
  return { title: title.slice(0, 300), goal, lines: kids.map(k => `Fixed: ${k.title}`), ...(Number.isInteger(o.line) && o.line >= 1 ? { line: o.line } : {}), children: kids };
}

// ---- Picks the owner approved ------------------------------------------------------------------------------------------
// An approved audit pick is a `pick` entry on the audit ticket: the findings, the owner's answer, and where it was asked. It waits
// for the outcome review of the outcome that holds the audit, which decides the shape. A `need` entry on the audit ticket with the
// same round marks it filed (fileOutcome writes it).
export const pickNeedKey = (ticket, round) => `need:pick:${ticket}:${round}`;

export function pendingPicks(db, outcome) {
  const out = [];
  const walk = id => { for (const c of db.children(id)) { walk(c.id); for (const e of db.entries(c.id, 'pick')) if (!db.entries(c.id, 'need').some(n => n.key === pickNeedKey(c.id, e.body.round))) out.push(e.body); } };
  walk(outcome);
  return out;
}

// What the review's agent sees (the `outcome.filing` step's output): everything it needs to decide a shape, nothing it must guess.
export function filingContext(db, rules, ticket, { parentJob = 'review' } = {}) {
  const picks = pendingPicks(db, ticket.id);
  const kinds = ['review', ...(picks.length ? ['audit-pick'] : [])];
  const fs = picks.flatMap(p => p.findings);
  const hint = { title: [ticket.title, ...fs.map(f => f.title)].join(' '), goal: [goalOf(ticket.body), ...fs.map(f => f.body)].join(' '), lines: db.lines(ticket.id).map(l => l.text), repo: ticket.repo };
  return { preferences: preferencesFor(rules, db, ticket, kinds).map(({ rule, source, shape }) => ({ rule, ...(source ? { source } : {}), ...(shape ? { shape } : {}) })),
    repos: rules?.repos ?? [], candidates: candidatesFor(db, ticket.id, hint, { parentJob }), picks };
}
