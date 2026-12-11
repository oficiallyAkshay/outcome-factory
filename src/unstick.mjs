// Bad ticket data never waits in silence (owner, 2026-12-10). Two rules, plain code:
// 1. A ticket with no repository takes one as src/child.mjs repoFrom says (its "Repository:" line, its parent, the tickets that serve
//    its Done-when line, the tickets beside it), and the tracker ticket gets it as a repo:<name> label. With none, and only when it
//    would start otherwise, the owner is asked which one; his answer is written as the label too.
// 2. An outcome with only parked tickets left in it can never finish: the owner is asked, once for that set, whether or not
//    other work waits on it.
import { board, holdReason, mayMove, isGate, settled } from './router.mjs';
import { modeOf } from './lanes.mjs';
import { raise } from './questions.mjs';
import { repoFrom } from './child.mjs';

const DROP = 'Drop it', NOW = 'Do them now', DROP_ALL = 'Drop them', KEEP = 'Leave them parked';
const open = t => !!t && !settled(t) && !['closed', 'cancelled'].includes(t.intent);

// Returns null when nothing has to be written or asked, so a quiet pass of the controller stays one synchronous step; else a promise.
export function unstick(db, L, adapters = {}, rules = {}) {
  const todo = [];
  const moving = applyAnswers(db, adapters, rules, todo);
  const all = db.tickets();
  const byId = new Map(all.map(t => [t.id, t]));
  const kids = new Map();
  for (const t of all) if (t.parent) (kids.get(t.parent) ?? kids.set(t.parent, []).get(t.parent)).push(t);
  const B = board(db, L, all);
  if (rules.repos?.length) repoRule(db, L, B, { byId, kids, all, moving }, adapters, rules, todo);
  parkedRule(db, L, B, { byId, kids, all }, adapters, rules, todo);
  labels(db, adapters, todo);
  return todo.length ? (async () => { for (const job of todo) await job(); })() : null;
}

export const guessRepo = (t, { byId, kids }, repos) => repoFrom(t, byId.get(t.parent), (kids.get(t.parent) ?? []).filter(k => k.id !== t.id), repos);

// A repository the engine set (a guess or his answer, a repo-guess note) goes to the tracker ticket as its repo:<name> label, once:
// the repo-label note marks it written, and a write that failed is tried again on the next pass. The local board is the database itself.
function labels(db, adapters, todo) {
  if (!adapters.tracker?.setRepo) return;
  for (const e of db.keyed('repo-guess:')) {
    const t = db.ticket(e.ticket);
    if (!t?.repo || t.source === 'local' || db.keyed(`repo-label:${t.id}:${t.repo}`).some(x => x.key === `repo-label:${t.id}:${t.repo}`)) continue;
    todo.push(async () => {
      await adapters.tracker.setRepo(t.id, t.repo);
      db.addEntry({ ticket: t.id, kind: 'note', key: `repo-label:${t.id}:${t.repo}`, body: { text: `The ticket now has the repo:${t.repo} label.` } });
    });
  }
}

function repoRule(db, L, B, idx, adapters, rules, todo) {
  for (const t of idx.all) {
    if (t.repo || !t.job || isGate(t) || !open(t) || idx.kids.has(t.id) || idx.moving.has(t.id)) continue;
    const found = guessRepo(t, idx, rules.repos);
    if (found) {
      db.upsertTicket({ id: t.id, source: t.source, repo: found });
      db.addEntry({ ticket: t.id, kind: 'note', key: `repo-guess:${t.id}`, body: { text: `No repo label: taken as ${found}, from its text, its parent or the tickets beside it.` } });
      continue;
    }
    if (holdReason(db, t) !== null || !mayMove(t, B, L)) continue;
    let top = t;
    for (let hops = 0; idx.byId.get(top.parent) && hops < 50; hops++) top = idx.byId.get(top.parent);
    const near = new Set();
    const walk = x => { if (x.repo && rules.repos.includes(x.repo)) near.add(x.repo); for (const k of idx.kids.get(x.id) ?? []) walk(k); };
    walk(top);
    const choices = [...near].sort().slice(0, 3);
    todo.push(() => put(db, t.id, 'repo', '', {
      text: `Which repository is "${t.title}" for? It has no repo label, so it cannot start. Pick one or type its name.`,
      choices: [...choices.map(label => ({ label })), { label: DROP }],
      suggestion: choices[0] ?? 'Type the repository name', evidence: choices.length ? `Other tickets of ${top.id} use ${choices.join(', ')}` : `No ticket of ${top.id} names a repository`,
    }, adapters, rules));
  }
}

// What a ticket waits for, followed down to the tickets that wait for nothing: its blockers, its outcomes' blockers, its open children.
function leavesOf(id, idx, memo, path = new Set()) {
  if (memo.has(id)) return memo.get(id);
  const t = idx.byId.get(id);
  path.add(id);
  const deps = new Set((t.blockers ?? []).filter(b => open(idx.byId.get(b))));
  for (let p = idx.byId.get(t.parent), hops = 0; p && hops < 50; p = idx.byId.get(p.parent), hops++)
    for (const b of p.blockers ?? []) { const x = idx.byId.get(b); if (b !== id && open(x) && x.parent !== p.id && !path.has(b)) deps.add(b); }
  for (const k of idx.kids.get(id) ?? []) if (!isGate(k) && open(k)) deps.add(k.id);
  const out = new Set();
  for (const d of deps) if (!path.has(d)) for (const leaf of leavesOf(d, idx, memo, path)) out.add(leaf);
  if (!deps.size) out.add(id);
  path.delete(id);
  memo.set(id, out);
  return out;
}

const under = (id, top, idx) => { for (let t = idx.byId.get(id), hops = 0; t && hops < 50; t = idx.byId.get(t.parent), hops++) if (t.parent === top) return true; return false; };

// Every listed, live outcome whose open work is all parked tickets under it asks once for that set, whether or not other work waits on it.
// An outcome inside one that is itself all parked is left to the outer one: one question for the whole tree.
function parkedRule(db, L, B, idx, adapters, rules, todo) {
  const memo = new Map();
  const stuck = new Map();
  for (const { id } of db.outcomes()) {
    const x = idx.byId.get(id);
    if (!open(x) || x.intent === 'held' || B.signed(x) || !idx.kids.has(id)) continue; // behind a stop sign nothing is asked
    const lane = [...L.lanes, ...L.pools].find(l => l.id === B.route(x));
    if (!lane || modeOf(lane) !== 'live') continue;
    const leaves = [...leavesOf(id, idx, memo)].sort();
    if (leaves.every(l => l !== id && idx.byId.get(l).intent === 'held' && !idx.byId.get(l).signed && under(l, id, idx))) stuck.set(id, leaves);
  }
  for (const [id, leaves] of stuck) {
    if ([...stuck.keys()].some(o => o !== id && under(id, o, idx))) continue;
    const x = idx.byId.get(id), set = leaves.join(',');
    if (db.keyed(`unstick:${id}:`).some(e => e.key.endsWith(':parked') && setOf(e) === set) || db.openQuestion(id)) continue;
    const behind = idx.all.filter(t => open(t) && t.id !== id && !under(t.id, id, idx) && [...leavesOf(t.id, idx, memo)].some(l => leaves.includes(l))).length;
    todo.push(() => put(db, id, 'parked', set, {
      text: [`Only parked tickets are left in "${x.title}", so it cannot finish.${behind ? ` ${behind} ticket${behind === 1 ? '' : 's'} wait${behind === 1 ? 's' : ''} behind it.` : ''}`,
        ...leaves.slice(0, 8).map(l => `- ${l}: ${idx.byId.get(l).title}`), ...(leaves.length > 8 ? [`- and ${leaves.length - 8} more`] : [])].join('\n'),
      choices: [{ label: NOW, description: 'They move to To Do and start.' }, { label: DROP_ALL, description: `They are cancelled${behind ? ', and the waiting work goes on' : ''}.` }, { label: KEEP, description: 'Nothing changes. Not asked again for these.' }],
      suggestion: NOW, evidence: `Parked: ${leaves.join(', ')}`,
    }, adapters, rules));
  }
}

// The mark of a question these rules asked: key unstick:<ticket>:<round>:<repo|parked>, and for parked the tickets in its words.
const setOf = e => e.body.text.split(': ')[1] ?? '';

async function put(db, ticket, what, set, q, adapters, rules) {
  if (db.openQuestion(ticket)) return;
  const round = await raise(db, ticket, { quoted: true, class: 'other', ...q }, adapters, rules);
  db.addEntry({ ticket, kind: 'note', key: `unstick:${ticket}:${round}:${what}`, body: { text: set ? `Asked about parked tickets: ${set}` : 'Asked which repository' } });
}

// Move a ticket in its tracker (a local one has none) and store the intent that state means. The sign route uses it too (src/api.mjs).
export async function move(db, adapters, id, state, intent) {
  if (adapters.tracker?.moveTo && db.ticket(id).source !== 'local') {
    if (!await adapters.tracker.moveTo(id, state)) throw new Error(`no state ${state} for ${id}`);
  }
  db.upsertTicket({ id, source: db.ticket(id).source, intent });
}

// An answered question of these rules takes effect once. A repository is set at once, so this same pass sees it; a move in the
// tracker is owed work (todo), and its tickets are returned so the rules do not ask about them again meanwhile.
function applyAnswers(db, adapters, rules, todo) {
  const moving = new Set();
  for (const e of db.keyed('unstick:')) {
    const [round, what] = e.key.split(':').slice(-2);
    const done = `unstuck:${e.ticket}:${round}`;
    if (db.keyed(done).length) continue;
    const a = db.entries(e.ticket, 'answer').find(x => x.round === Number(round));
    if (!a) continue;
    const said = `${a.body.choice ?? ''} ${a.body.text ?? ''}`.trim();
    const mark = () => db.addEntry({ ticket: e.ticket, kind: 'note', key: done, body: { text: `Answered: ${said}` } });
    const [state, intent] = what === 'parked' && a.body.choice === NOW ? ['Todo', 'open']
      : (what === 'parked' && a.body.choice === DROP_ALL) || a.body.choice === DROP ? ['Canceled', 'cancelled'] : [];
    if (!state) {
      const repo = what === 'repo' && (rules.repos ?? []).find(r => said.split(/[\s,:]+/).includes(r));
      if (repo) {
        db.upsertTicket({ id: e.ticket, source: db.ticket(e.ticket).source, repo });
        db.addEntry({ ticket: e.ticket, kind: 'note', key: `repo-guess:${e.ticket}`, body: { text: `No repo label: set to ${repo} by the owner's answer.` } });
      }
      mark();
      continue;
    }
    const ids = what === 'parked' ? setOf(e).split(',').filter(id => db.ticket(id)?.intent === 'held') : [e.ticket];
    for (const id of ids) moving.add(id);
    todo.push(async () => { for (const id of ids) await move(db, adapters, id, state, intent); mark(); });
  }
  return moving;
}
