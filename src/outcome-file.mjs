// One way to file a new outcome from inside the engine: a compound outcome is a head ticket that holds the goal and its
// "## Done when" lines (never the work), and child tickets that each serve one of those lines. The outcome review's `files`
// verdict and an approved audit pick both file through fileOutcome, so the rules are written once:
//  - an open outcome of the same title under the same parent is reused, never twinned (the children join it);
//  - the head and every child are filed in Backlog; the head runs the outcome review, the children run the default job;
//  - a child names the line it serves (1 is the first line of the head) and carries its own checkable "## Done when";
//  - a child has no blocker unless its spec lists `needs` (keys of earlier children): an unordered child is not held;
//  - the owner's answer that asked for it is kept as a 'need' entry on the source ticket: { kind, title, why, source, answer, outcome }.
// A repeat of the same key files nothing more: the head is recorded as made on the parent, each child on the head.
import { fileChild, screenChildren } from './child.mjs';
import { isGate } from './router.mjs';
import { doneWhenDetail, doneWhenEnd } from './stage.mjs';

export const FALLBACK_DONE = 'The problem described above no longer occurs, and a check proves it';
const norm = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const text = x => String(x ?? '').trim();
export const doneSection = lines => `## Done when\n${(lines?.length ? lines : [FALLBACK_DONE]).map(d => `- ${d}`).join('\n')}\n`;

// A head's text: the goal in words, then its Done-when lines. The work is in the children.
export const headBody = (why, lines) => `${text(why)}\n\n${doneSection(lines)}`;

// The head's text with the Done-when lines it lacks added after its last one; null when it has them all.
export function withLines(body, lines) {
  const have = new Set(doneWhenDetail(body).map(l => norm(l.text)));
  const add = lines.filter(l => !have.has(norm(l)));
  if (!add.length) return null;
  const at = doneWhenEnd(body);
  if (at === null) return `${text(body)}\n\n${doneSection(add)}`;
  const rows = String(body).split('\n');
  rows.splice(at, 0, ...add.map(l => `- ${l}`));
  return rows.join('\n');
}

// An open outcome of this title under this parent (it has Done-when lines or children, and is not closed).
function reusable(db, parent, title) {
  const want = norm(title);
  return db.children(parent).find(t => !isGate(t) && t.stage !== 'done' && t.intent !== 'closed' && norm(t.title) === want
    && (db.children(t.id).length > 0 || doneWhenDetail(t.body).length > 0 || db.lines(t.id).length > 0)) ?? null;
}

// spec: { key, parent, title, why, lines: [text], children: [{ key, title, body, done: [text], repo, line (1-based, into lines), needs: [child keys], job }],
//         source (a ticket id), answer (the owner's words), line (the parent's Done-when line the head serves), repo, reuse = true }
// Returns { head, children: [ids], reused }.
export async function fileOutcome(db, adapters, rules, spec) {
  const { key, parent, title, why = '', children = [], source = null, answer = null, reuse = true } = spec;
  if (!key || !parent || !text(title)) throw new Error('an outcome needs a key, a parent and a title');
  if (!children.length) throw new Error('an outcome needs at least one child ticket');
  const lines = spec.lines?.length ? spec.lines.map(text).filter(Boolean) : children.map(c => `Fixed: ${text(c.title)}`);
  const headKey = `${key}:outcome`;
  const made = db.entries(parent, 'made').find(e => e.key === headKey);
  const found = made ? null : reuse ? reusable(db, parent, title) : null;
  const repos = [...new Set(children.map(c => c.repo).filter(Boolean))];
  const specs = children.map((c, i) => ({ ...c, line: c.line ?? (spec.lines?.length ? null : i + 1), body: `${text(c.body)}\n\n${doneSection(c.done)}` }));
  screenChildren(db, rules?.screen, source ?? parent, [{ title, body: headBody(why, lines) }, ...specs.map(c => ({ title: c.title, body: c.body }))]);
  let head = made?.body.id ?? found?.id;
  if (!head) {
    head = await fileChild(db, adapters, parent, { key: headKey, title: text(title), body: headBody(why, lines), job: adapters.tracker?.parentJob ?? 'review',
      repo: repos.length === 1 ? repos[0] : null, line: Number.isInteger(spec.line) && spec.line >= 1 ? spec.line : null, backlog: true });
  }
  // A reused head gains the Done-when lines it lacks: in the tracker and in the engine (its own text is read again at once).
  if (found) {
    const body = withLines(db.ticket(head)?.body, lines);
    if (body !== null) {
      await adapters.tracker.updateBody?.(head, body);
      db.upsertTicket({ id: head, source: db.ticket(head).source, body });
    }
  }
  // The head's own Done-when lines are the ones a child can serve; a child names a line of this spec's list, found by its text in the head.
  const have = db.lines(head).length || doneWhenDetail(db.ticket(head)?.body).length;
  const places = doneWhenDetail(db.ticket(head)?.body).map(l => norm(l.text));
  const place = n => (found && spec.lines?.length !== 0 ? places.indexOf(norm(lines[n - 1])) + 1 || null : n);
  const ids = {};
  const out = [];
  for (const c of specs) {
    const line = Number.isInteger(c.line) && c.line >= 1 && c.line <= have ? place(c.line) : null;
    ids[c.key] = await fileChild(db, adapters, head, { key: `${key}:${c.key}`, title: text(c.title), body: c.body, repo: c.repo ?? null, line,
      blockers: (c.needs ?? []).map(k => ids[k]).filter(Boolean), job: c.job ?? adapters.tracker?.defaultJob ?? 'build', backlog: true });
    out.push(ids[c.key]);
  }
  if (source && !db.entries(source, 'need').some(e => e.key === `need:${key}`))
    db.addEntry({ ticket: source, kind: 'need', key: `need:${key}`, body: { kind: 'new-outcome', title: text(title), why: text(why), source, answer: answer == null ? null : text(answer), outcome: head } });
  return { head, children: out, reused: !!found };
}
