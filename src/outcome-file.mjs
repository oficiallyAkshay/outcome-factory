// One way to file a new outcome from inside the engine: a compound outcome is a head ticket that holds the goal and its
// "## Done when" lines (never the work), and child tickets that each serve one of those lines. The outcome review's `files`
// verdict and an approved audit pick both file through fileOutcome, so the rules are written once:
//  - the shape is a plan tree (src/filing.mjs): a node with children is an outcome head, a node without is a ticket; heads nest;
//  - a head the plan says to reuse (`reuse`: an open outcome id the agent was shown) is extended, never twinned: its new Done-when
//    lines are appended through the tracker's updateBody; a reuse that is closed, unknown, not a candidate or an ancestor is refused
//    and the node is filed new;
//  - the head and every child are filed in To Do, so they start (owner, 2026-12-09: a review's filed tickets sat in Backlog and never ran; a ticket that waits on a pick is never filed, and one that needs another is blocked, not parked); the head runs the outcome review, the children run the default job;
//  - a child names the line it serves (1 is the first line of the head) and carries its own checkable "## Done when";
//  - a child has no blocker unless its spec lists `needs` (keys of earlier children): an unordered child is not held;
//  - the owner's answer that asked for it is kept as a 'need' entry on the source ticket: { kind, title, why, source, answer, outcome }.
// A repeat of the same key files nothing more: the head is recorded as made on the parent, each child on the head.
import { fileChild } from './child.mjs';
import { attachShots, pickedShots } from './attachments.mjs';
import { isGate } from './router.mjs';
import { ended } from './board-facts.mjs';
import { doneWhenDetail, stampKeys } from './stage.mjs';
import { writeProofs, writeReasons, reasonsOf, reasonKey } from './proof-write.mjs';
import { misplacedTickets, misplacedText } from './line-fit.mjs';
import { candidatesFor, reuseRefusal, ancestorsOf, norm, planLeaves, readable, rootOf, filedKeys, isFiled, pathsOf } from './filing.mjs';
import { withEngine } from './proof-typed.mjs';
import { copyOf, copyPool, auditStart, copyRefusal, readCopies } from './audit-copy.mjs';

// The engine's cheap model call for the copy check, or none (src/audit-copy.mjs readCopies).
const completeOf = adapters => { const c = adapters?.agent?.complete; return c && (q => c.call(adapters.agent, q)); };

export const FALLBACK_DONE = 'The problem described above no longer occurs, and a check proves it';
const text = x => String(x ?? '').trim();
// A Done-when line is a short title, and may carry one sentence of detail after a line break ("Site matches main\nThe live
// site serves the files main has."): the title is the item, the detail its indented row (src/stage.mjs reads it as the description).
// A line's own `[key]` (one another line's After row names) is no part of its title.
export const lineTitle = l => text(l).split('\n')[0].replace(/\s*\\?\[[a-z0-9][a-z0-9-]*\\?\]\s*$/, '').trim();
// A Proof or After row (src/proof.mjs) keeps its own row, so it still starts its line.
const ROW = /^(Proof|After):/i;
const lineRows = l => {
  const [t, ...d] = text(l).split('\n'), rows = d.map(x => x.trim()).filter(Boolean);
  const det = rows.filter(x => !ROW.test(x)).join(' ');
  return [`- ${t.trim()}`, ...(det ? [det] : []), ...rows.filter(x => ROW.test(x))].map((x, i) => (i ? `      ${x}` : x));
};
export const doneSection = lines => `## Done when\n${(lines?.length ? lines : [FALLBACK_DONE]).flatMap(lineRows).join('\n')}\n`;

// A head's text: the goal in words, then its Done-when lines. The work is in the children.
// sections: [{ title, text }], written whole after the Done-when list (a plan's Rulings and Looked up).
export const headBody = (why, lines, sections = []) => stampKeys(`${text(why)}\n\n${doneSection(lines)}${sections.map(s => `\n## ${text(s.title)}\n\n${text(s.text)}\n`).join('')}`); // each line with its key

// The text with `lines` added to its Done-when section (one `- line` each); a body with no section gets one.
export function appendLines(body, lines) {
  if (!lines.length) return String(body ?? '');
  const rows = String(body ?? '').split('\n');
  const at = rows.findIndex(l => /^\s*(#+\s*)?(done when|kept true when)\b/i.test(l));
  if (at < 0) return `${String(body ?? '').trimEnd()}\n\n${doneSection(lines)}`;
  let end = at;
  for (let i = at + 1; i < rows.length; i++) { if (end === at && rows[i].trim() === '') continue; /* Linear keeps a blank line under the heading */ if (/^\s*[-*]\s/.test(rows[i]) || (/^\s+\S/.test(rows[i]) && end > at)) end = i; else if (rows[i].trim() === '' || /^\s*#/.test(rows[i])) break; else end = i; }
  rows.splice(end + 1, 0, ...lines.flatMap(lineRows));
  return rows.join('\n');
}

const keyOf = (c, i) => text(c.key) || `c${i}`;
const isHeadNode = n => Array.isArray(n.children) && n.children.length > 0;

// plan: a tree of nodes (schemas/plan.json): { title, goal, lines, line, repo, reuse, children: [node] }. A node with children is an
// outcome head; one without is a ticket { title, body, done, repo, line, needs, job }. line: the line of the parent's Done-when
// list a node serves (1 is the first). key: the idempotency key of the whole filing. candidates: the ids a reuse may name (the ones
// the agent was shown); with none given, the engine lists them itself. Returns { head, children: [ids under the head], reused,
// all: [every id filed], refused: [{ id, why }] }.
// A plan tree is a session filing (src/child.mjs fileChild `session`): a review's agent session or the owner's pick shaped it, so its
// tickets serve their lines, and the outcome it files is fully filed. Only the engine's own fixes carry the engine mark.
export async function fileTree(db, adapters, rules, { key, parent, plan, source = null, answer = null, line = null, candidates = null, need = true, beside = false, into = null, approved = false }) {
  if (!key || !parent || !text(plan?.title)) throw new Error('an outcome needs a key, a parent and a title');
  if (!isHeadNode(plan)) throw new Error('an outcome needs at least one child ticket');
  const hint = { title: planLeaves(plan).map(n => n.title).concat(plan.title).join(' '), goal: plan.goal ?? plan.why, lines: plan.lines, repo: plan.repo };
  const machines = withEngine(rules?.filing?.machines);
  const allowed = new Set((candidates ?? candidatesFor(db, parent, hint, { parentJob: adapters.tracker?.parentJob ?? 'review' }).map(c => c.id)));
  // beside: the top head sits next to its source (parent = the source's parent, none when the source is top level), never under it, and
  // does not block it. into: the head an earlier filing from this source made; this filing extends it. approved: the owner's pick is
  // his approval, so the heads and tickets filed are To Do (they start).
  const under = beside ? db.ticket(parent)?.parent ?? null : undefined;
  const skip = [parent, source, ...ancestorsOf(db, parent), ...(source ? ancestorsOf(db, source) : [])].filter(Boolean);
  const shape = (n, K) => ({ ...n, K, title: readable(n.title), children: n.children?.map((c, i) => shape(c, `${K}:${keyOf(c, i)}`)) });
  const tree = shape(plan, key);
  const all = [], refused = [], covered = [];
  // The copy check of every finding this route files (src/audit-copy.mjs): a leaf that a ticket of its repository (open, or finished since
  // the audit started) already covers is not filed, and the ticket that covers it is named in a note on the outcome. A board that cannot
  // be read files nothing.
  const parentJob = adapters.tracker?.parentJob ?? 'review', since = auditStart(db, parent);
  const copyFor = c => { try { return copyOf(db, { title: c.title, body: c.body, repo: c.repo ?? null }, copyPool(db, { repo: c.repo ?? null, since, skip: [parent, source].filter(Boolean), parentJob })); } catch (e) { throw new Error(copyRefusal(e)); } };
  const rootOfCopy = id => { const t = db.ticket(id); return t?.outcome && t.outcome !== id ? t.outcome : t?.parent ?? id; };
  if (!into && !tree.reuse && !db.entries(parent, 'made').some(e => e.key === `${key}:outcome`)) {
    const leaves = planLeaves(tree);
    try { await readCopies(db, completeOf(adapters), leaves.map(c => ({ title: c.title, body: c.body, repo: c.repo ?? null })), { since, skip: [parent, source].filter(Boolean), parentJob }); } catch (e) { throw new Error(copyRefusal(e)); }
    const found = leaves.map(copyFor);
    if (leaves.length && found.every(Boolean)) {
      for (const [i, f] of found.entries()) covered.push({ key: leaves[i].K, title: leaves[i].title, id: f.id });
      if (source) db.addEntry({ ticket: source, kind: 'note', key: `copy:${key}`, body: { text: `Not filed: every ticket of this plan is already covered: ${covered.map(x => `${x.id} ("${x.title}")`).join('; ')}.` } });
      return { head: rootOfCopy(found[0].id), children: [], reused: true, all: [], refused: [], covered };
    }
  }
  let reusedTop = false;
  const reusedHeads = new Set();

  async function fileHead(n, parentId, serve, top, parentReused = false) {
    const kids = n.children;
    const lines = n.lines?.length ? n.lines.map(text).filter(Boolean) : [text(n.title)].filter(Boolean); // no lines named: one line for the head, every ticket serves it (a line holds many tickets)
    const headKey = `${n.K}:outcome`;
    const made = db.entries(parentId, 'made').find(e => e.key === headKey);
    let head = made?.body.id ?? null;
    // A repo outcome under a head that is being extended is that repo's existing outcome: the same repository is never filed twice.
    const same = !n.reuse && !top && parentReused && n.repo && isHeadNode(n)
      ? db.children(parentId).find(c => c.kind !== 'gate' && c.repo === n.repo && (db.children(c.id).length || c.job === (adapters.tracker?.parentJob ?? 'review')) && !reuseRefusal(db, c.id, {}))?.id : null;
    const reuseId = n.reuse ?? (top ? into : null) ?? same;
    if (!head && reuseId) {
      const why = reuseRefusal(db, reuseId, { allowed: reuseId === n.reuse ? allowed : null, skip });
      if (why) refused.push({ id: reuseId, why, title: n.title });
      else {
        head = reuseId;
        if (top) reusedTop = true;
        reusedHeads.add(head);
        if (n.lines?.length) {
          // A line a reuse adds is served by a ticket that names it, and each ticket sits on the line its title fits (src/round-lines.mjs).
          const had = new Set(doneWhenDetail(db.ticket(head)?.body).map(l => norm(l.text))), tickets = (kids ?? []).filter(c => !isHeadNode(c));
          const bare = lines.map((t, i) => ({ line: i + 1, text: t })).filter(l => !had.has(norm(lineTitle(l.text))) && !tickets.some(c => c.line === l.line));
          if (bare.length && tickets.some(c => c.line != null)) throw new Error(`a line added to ${head} has no ticket: ${bare.map(l => `line ${l.line} ("${lineTitle(l.text)}")`).join('; ')}. Give each new line a ticket that names it, or leave the line out`);
          const wrong = misplacedTickets(lines.map((t, i) => ({ line: i + 1, text: lineTitle(t) })), tickets.map((c, i) => ({ key: keyOf(c, i), title: c.title, line: c.line ?? null })));
          if (wrong.length) throw new Error(`a ticket of the plan for ${head} sits on a line it does not serve: ${wrong.map(misplacedText).join('; ')}`);
          await addLines(db, adapters, head, lines);
        } // a reuse with no lines named adds none: its tickets tie to a line it has
        if (!db.entries(parentId, 'made').some(e => e.key === headKey)) db.addEntry({ ticket: parentId, kind: 'made', key: headKey, body: { id: head } });
      }
    }
    // after (top head only): the open tickets the new outcome waits on, named by the filer from `queue` and `open`. They become its
    // blockers, and an outcome filed at the top of a work stream is placed right behind the last of them (owner, 2026-12-12: a fix
    // outcome landed at the top of the tree with nothing before it). An id that is closed, unknown, a gate, or the source's own
    // line of ancestors (which waits on this work) is dropped.
    const after = top && !head ? afterOf(n.after) : [];
    if (!head) {
      const repos = [...new Set(planLeaves(n).map(c => c.repo).filter(Boolean))];
      head = await fileChild(db, adapters, parentId, { key: headKey, title: text(n.title), body: headBody(n.goal ?? n.why, lines), job: adapters.tracker?.parentJob ?? 'review',
        repo: n.repo ?? (repos.length === 1 ? repos[0] : null), ...(!n.repo && repos.length > 1 ? { noRepo: true } : {}) /* leaves in several repos: the head belongs to none, never to its parent's */, line: Number.isInteger(serve) && serve >= 1 ? serve : null, ...(after.length ? { blockers: after } : {}), ...(top && beside ? { under } : {}), session: true });
    }
    all.push(head);
    // The head's own Done-when lines are the ones a child can serve; a reused head may hold the same line at another number.
    const mine = db.lines(head).map(l => norm(l.text)), count = mine.length || doneWhenDetail(db.ticket(head)?.body).length;
    // Its typed proofs go on its lines through the one proof writer (src/proof-write.mjs), never into its text; a line that has a
    // proof keeps it (a repeat of the filing writes nothing new).
    const typed = (n.proofs ?? []).map(p => ({ line: mine.indexOf(norm(lineTitle(lines[p.line - 1]))) + 1, proof: p.proof }))
      .filter(p => p.line >= 1 && !db.lines(head).find(l => l.line === p.line)?.proof);
    if (typed.length) writeProofs(db, head, typed, { machines, repoInfo: adapters.repoInfo, standard: true });
    // Its reasons are stored with the proofs, by the line's title. A line of the plan with neither is still filed; the receipt names it.
    if (n.lines?.length && n.children?.length) {
      const titles = db.lines(head).map(l => l.text), at = r => titles.findIndex(t => norm(t) === norm(lineTitle(lines[r.line - 1]))) + 1;
      writeReasons(db, head, (n.reasons ?? []).map(r => ({ line: at(r), reason: r.reason })).filter(r => r.line >= 1), titles);
      const kept = reasonsOf(db, head), bare = db.lines(head).filter(l => !l.proof && !kept.has(reasonKey(l.text)) && lines.some(t => norm(lineTitle(t)) === norm(l.text)));
      if (bare.length && !db.entries(head, 'note').some(e => e.key === `bare:${head}`))
        db.addEntry({ ticket: head, kind: 'note', key: `bare:${head}`, body: { text: `Filed with no proof and no reason on: ${bare.map(l => `line ${l.line} ("${String(l.text).split('\n')[0].slice(0, 60)}")`).join('; ')}. Give each a proof or a reason.` } });
    }
    const lineOf = (c, i) => {
      const want = Number.isInteger(c.line) && c.line >= 1 ? c.line : n.lines?.length ? (count === 1 ? 1 : null) : 1;
      if (want === null) return null;
      const at = mine.indexOf(norm(lineTitle(lines[want - 1])));
      return at >= 0 ? at + 1 : want <= count ? want : null;
    };
    const ids = {}, out = [];
    for (const [i, c] of kids.entries()) {
      const ck = keyOf(c, i), line = lineOf(c, i);
      const blockers = (c.needs ?? []).map(k => ids[k]).filter(Boolean);
      if (isHeadNode(c)) ids[ck] = (await fileHead(c, head, line, false, reusedHeads.has(head))).head;
      else if (!db.entries(head, 'made').some(e => e.key === c.K) && (ids[ck] = copyFor(c)?.id)) {
        covered.push({ key: c.K, title: c.title, id: ids[ck] });
        db.addEntry({ ticket: head, kind: 'note', key: `copy:${c.K}`, body: { text: `Not filed: ${ids[ck]} already covers "${c.title}".` } });
      } else {
        ids[ck] = await fileChild(db, adapters, head, { key: c.K, title: text(c.title), body: `${text(c.body)}\n\n${doneSection(c.done)}`, repo: c.repo ?? null, line,
          blockers, job: c.job ?? adapters.tracker?.defaultJob ?? 'build', ...(c.roles?.length ? { roles: c.roles } : {}), session: true });
        all.push(ids[ck]);
        if (c.covers?.length) db.addEntry({ ticket: ids[ck], kind: 'covers', key: `covers:${ids[ck]}`, body: { keys: c.covers, source } }); // "these 3 picks became 1 ticket"
        if (c.covers?.length) attachShots(db, ids[ck], pickedShots(db));
      }
      out.push(ids[ck]);
    }
    return { head, children: out };
  }

  function afterOf(ids) {
    const no = new Set(skip);
    return [...new Set((Array.isArray(ids) ? ids : []).map(text).filter(Boolean))].filter(id => { const t = db.ticket(id); return t && !no.has(id) && !isGate(t) && !ended(t); });
  }
  const done = await fileHead(tree, parent, line, true);
  // A new outcome at the top of a work stream sits behind the last outcome it waits on.
  const waits = !reusedTop && under === null ? afterOf(plan.after) : [];
  if (waits.length) {
    const order = Math.max(...waits.map(id => db.outcome(rootOf(db, id))?.order ?? -Infinity));
    if (Number.isFinite(order) && db.outcome(done.head)) db.placeOutcome(done.head, { order });
  }
  if (need && source && !db.entries(source, 'need').some(e => e.key === `need:${key}`))
    db.addEntry({ ticket: source, kind: 'need', key: `need:${key}`, body: { kind: 'new-outcome', title: readable(plan.title), why: text(plan.goal ?? plan.why), source, answer: answer == null ? null : text(answer), outcome: done.head, plan } });
  return { ...done, reused: reusedTop, all, refused, covered };
}

// The owner's picks as tickets under the outcome that holds the audit, on the line they serve (owner, 2026-12-12: "should have been
// filed intelligently by the filer in the correct blocking order"). leaves: [{ key, title, body, done, repo, covers, job, roles }],
// in the order picked; picks: the pick entries' bodies they come from. A leaf whose every key is already filed under the holder (a
// `covers` entry) is not filed again. Each serves the line its finding names, else its pick's line. Blockers follow the outcome's order: the audit a fix came from while it is open, and an open
// fix of the same repository, picked before it, that names one of the same files. What is done blocks nothing. Returns [ids].
export async function filePicksUnder(db, adapters, rules, holder, leaves, { key, picks, line = null }) {
  const from = new Map(picks.flatMap(p => (p.findings ?? []).map(f => [f.key, p]))), own = new Map(picks.flatMap(p => (p.findings ?? []).map(f => [f.key, f.line])));
  const live = id => { const t = db.ticket(id); return !isGate(t) && !ended(t); };
  const filed = filedKeys(db, holder);
  const fixes = [...new Set(filed.map(f => f.id))].filter(live).map(id => ({ id, repo: db.ticket(id).repo ?? null, paths: pathsOf(db.ticket(id).body) }));
  const n = db.lines(holder).length || doneWhenDetail(db.ticket(holder)?.body).length;
  const out = [];
  for (const [i, c] of leaves.entries()) {
    const keys = (c.covers?.length ? c.covers : [c.key]).map(text).filter(Boolean);
    const audit = keys.map(k => from.get(k)?.ticket).find(Boolean) ?? null;
    if (keys.length && keys.every(k => isFiled(filed, k, from.get(k)?.ticket ?? null, holder))) continue;
    // The copy check (src/audit-copy.mjs): a pick that a ticket of its repository already covers files nothing, and a note names that ticket.
    let copy;
    try {
      const cand = { title: c.title, body: c.body, repo: text(c.repo) || null }, opt = { since: auditStart(db, holder), skip: [holder], parentJob: adapters.tracker?.parentJob ?? 'review' };
      await readCopies(db, completeOf(adapters), [cand], opt);
      copy = copyOf(db, cand, copyPool(db, { repo: cand.repo, ...opt }));
    } catch (e) { throw new Error(copyRefusal(e)); }
    if (copy) { if (!db.entries(holder, 'note').some(e => e.key === `copy:${key}:${keyOf(c, i)}`)) db.addEntry({ ticket: holder, kind: 'note', key: `copy:${key}:${keyOf(c, i)}`, body: { text: `Not filed: ${copy.id} already covers "${text(c.title)}".` } }); continue; }
    const serve = [...keys.map(k => own.get(k)), ...keys.map(k => from.get(k)?.line), line].find(x => Number.isInteger(x) && x >= 1 && x <= n) ?? null;
    const paths = pathsOf(c.body), repo = text(c.repo) || null;
    const audits = [...new Set(keys.map(k => from.get(k)?.ticket).filter(Boolean))].filter(live);
    const same = fixes.filter(f => f.repo === repo && paths.some(x => f.paths.includes(x))).map(f => f.id);
    const id = await fileChild(db, adapters, holder, { key: `${key}:${keyOf(c, i)}`, title: readable(c.title), body: `${text(c.body)}\n\n${doneSection(c.done)}`, ...(repo ? { repo } : {}), line: serve,
      blockers: [...new Set([...audits, ...same])], job: c.job ?? adapters.tracker?.defaultJob ?? 'build', ...(c.roles?.length ? { roles: c.roles } : {}), session: true });
    if (keys.length && !db.entries(id, 'covers').length) db.addEntry({ ticket: id, kind: 'covers', key: `covers:${id}`, body: { keys, source: audit ?? holder } });
    attachShots(db, id, picks.flatMap(p => p.findings ?? []));
    filed.push(...keys.map(k => ({ key: k, source: audit ?? holder, id })));
    fixes.push({ id, repo, paths });
    out.push(id);
  }
  return out;
}

// The one-level form: spec: { key, parent, title, why, lines: [text], proofs: [{ line, proof }], children: [{ key, title, body, done: [text], repo, line (1-based, into lines), needs: [child keys], job }],
//         source (a ticket id), answer (the owner's words), line (the parent's Done-when line the head serves), reuse (an open outcome id to extend), candidates }
export async function fileOutcome(db, adapters, rules, spec) {
  const { key, parent, title, why = '', children = [], source = null, answer = null } = spec;
  if (!key || !parent || !text(title)) throw new Error('an outcome needs a key, a parent and a title');
  if (!children.length) throw new Error('an outcome needs at least one child ticket');
  const lines = spec.lines?.length ? spec.lines.map(text).filter(Boolean) : null;
  const plan = { title: text(title), goal: text(why), ...(lines ? { lines } : {}), ...(spec.reuse ? { reuse: spec.reuse } : {}), ...(spec.repo ? { repo: spec.repo } : {}), ...(spec.proofs ? { proofs: spec.proofs } : {}),
    children: children.map((c, i) => ({ ...c, key: c.key ?? `c${i}`, line: c.line ?? (lines ? undefined : 1) })) };
  return fileTree(db, adapters, rules, { key, parent, plan, source, answer, line: spec.line, candidates: spec.candidates });
}

// The holder's Done-when line its picked fixes serve: the first line that speaks of fixing, else a new line added to its text.
export async function fixLineOf(db, adapters, holder) {
  const t = db.ticket(holder);
  if (!t) return null;
  const lines = doneWhenDetail(t.body);
  const at = lines.findIndex(l => /\bfix/i.test(`${l.text} ${l.detail ?? ''}`));
  if (at >= 0) return at + 1;
  await addLines(db, adapters, holder, [FIX_LINE]);
  return lines.length + 1;
}
export const FIX_LINE = 'Picked fixes landed\nThe findings you picked from these audits are fixed and merged.';

// The one writer of new Done-when lines: appends each line (its title, then its detail rows) whose title the outcome's text does not
// hold yet, stamps the line keys, and writes the text to the tracker and the engine. Returns the outcome's lines after it.
export async function addLines(db, adapters, id, lines) {
  const t = db.ticket(id);
  const had = new Set(doneWhenDetail(t.body).map(l => norm(l.text)));
  const add = lines.filter(l => !had.has(norm(lineTitle(l))));
  if (add.length) {
    const next = stampKeys(appendLines(t.body, add));
    if (adapters?.tracker?.updateBody) await adapters.tracker.updateBody(id, next);
    db.upsertTicket({ id, source: t.source, body: next }, { by: 'engine' });
  }
  return doneWhenDetail(db.ticket(id).body);
}
