// One way to file a child ticket, for a review that wants more work and for a workflow that files tickets.
import { ringOf, ringText, crossingOf, crossingText } from './ring.mjs';
import { asksOwner, noPick } from './roles.mjs';
import { approvedPlan, followsLine } from './documents.mjs';
import { titleKeys, withKey, doneWhenDetail } from './stage.mjs';
import { streamOf } from './lanes.mjs';
import { ticketFaults, ENGINE_LINE_TICKET, ENGINE_ROLE, engineLine } from './filing-check.mjs';
import { childRefusal } from './board-facts.mjs';
import { planWait, applyMove } from './wait-link.mjs';

// The repository a ticket with none of its own takes (owner, 2026-12-10): a "Repository: <name>" line in its text, else its parent's,
// else the one shared by the tickets that serve its Done-when line, else the one shared by the tickets beside it. Only a name in
// repos counts (null: any). None, or two that disagree: null.
export function repoFrom(t, parent, beside, repos = null) {
  const known = r => (r && (!repos || repos.includes(r)) ? r : null);
  const one = list => { const s = new Set(list.map(k => known(k.repo)).filter(Boolean)); return s.size === 1 ? [...s][0] : null; };
  // The "Repository:" line names it first; what follows the name on that line (a folder, a file list) does not hide it.
  const said = String(t.body ?? '').match(/^[\s>*_-]*repository[*_]*:[*_]*\s*`?([\w.-]+)`?(?![\w.-])/im)?.[1]?.replace(/\.+$/, '');
  const work = beside.filter(k => k.kind !== 'gate');
  return known(said) ?? known(parent?.repo) ?? (t.line != null ? one(work.filter(k => k.line === t.line)) : null) ?? one(work);
}

// The key a repository name stands for: a key of the config, else the one key whose GitHub name is the name (owner/name, or the name
// alone: `outcome-factory` is the key `outcome-factory-engine` for owner/outcome-factory). info: the config's adapters.repos
// ({ key: { github } }). None, or several keys with that GitHub name: null (a name that matches two is never guessed).
export function repoKeyOf(name, info) {
  const want = String(name ?? '').trim().toLowerCase();
  if (!want || !info) return null;
  const keys = Object.keys(info);
  if (keys.includes(name)) return name;
  const hit = keys.filter(k => { const g = String(info[k]?.github ?? '').toLowerCase(); return g && (g === want || g.split('/').pop() === want); });
  return hit.length === 1 ? hit[0] : null;
}

// The repository a filed ticket carries, from a name and the repositories the engine has (keys: a list of keys, info: adapters.repoInfo):
// a key stays; the GitHub name of one key becomes that key; any other name becomes `fallback` (the repository of the build that
// left the part), or null when there is none. One function for the filing and for the hold of src/unstick.mjs.
export function knownRepo(name, keys, info, fallback = null) {
  if (!name) return fallback ?? null;
  if (!Array.isArray(keys)) return name; // the engine has no list of repositories here: nothing to check against
  if (keys.includes(name)) return name;
  return repoKeyOf(name, info) ?? (fallback && keys.includes(fallback) ? fallback : null);
}

// The stream:<id> label of a ticket or the nearest ticket above it that has one, or null.
export function streamAbove(db, id) {
  const seen = new Set();
  for (let x = id && db.ticket(id); x && !seen.has(x.id); x = x.parent ? db.ticket(x.parent) : null) { seen.add(x.id); const s = streamOf(x); if (s) return s; }
  return null;
}

// A `key` already recorded on the parent returns its id and files nothing. The caller screens the text first.
// session: true for a filing a session or the owner shaped (the one ticket door, a plan tree, the owner's picks). Every other filing
// is the engine's own (a review's fix, a proof or watch fix, a revert, a workflow's filing): it carries the engine mark, a role the
// engine keeps and the tracker shows (src/roles.mjs), which the filing check never counts as serving a line (src/filing-check.mjs).
export async function fileChild(db, adapters, parent, spec) {
  // under: where the ticket sits in the tracker when that is not `parent` (a filed outcome placed beside its source has the source's
  // parent, or none). The 'made' record and the team still come from `parent`.
  // closed: why this child may go under a closed ticket that is no outcome (a revert undoes a fix where the fix sits).
  const { key, under, closed: closedOk, session = false, home: homeOf, ...t } = spec;
  const home = homeOf ?? adapters.home ?? null; // the fix outcome (config filing.alarms.under): a wait that would cross it moves the nit instead (src/wait-link.mjs)
  const place = under === undefined ? parent : under;
  const had = key && db.entries(parent, 'made').find(e => e.key === key);
  if (had) return had.body.id;
  // A child goes under an outcome or an open ticket (src/board-facts.mjs childRefusal): refused before any write, with the reason.
  const no = childRefusal(db, place, { kind: t.kind, parentJob: adapters.tracker?.parentJob ?? 'review', closedOk });
  if (no) throw Object.assign(new Error(`the filing check refuses "${t.title}": ${no}`), { kind: 'refused', faults: [{ text: no.split(', so ')[0] }] });
  // A ticket filed after the owner approved a plan names the plan's version and links its file (src/documents.mjs).
  const plan = t.kind === 'gate' ? null : approvedPlan(db, parent);
  if (plan && !String(t.body ?? '').includes(followsLine(plan))) t.body = `${followsLine(plan)}\n\n${t.body ?? ''}`.trim();
  // A ticket filed under an outcome carries its repository: its own, else one taken as repoFrom says (a filed ticket with no repo label
  // gets no job and never runs). A gate, and a head over several repositories (noRepo), have none. A ticket meant for the owner's look
  // (its text asks him, src/roles.mjs asksOwner, or a parent for his look) carries the owner-review role.
  const named = t.kind === 'gate' || t.noRepo ? null
    : t.job === (adapters.tracker?.parentJob ?? 'review') ? t.repo ?? null // an outcome: its own repository only, never a guess
    : t.repo ?? repoFrom(t, db.ticket(place) ?? db.ticket(parent), place ? db.children(place) : []) ?? db.ticket(parent)?.repo ?? null;
  // A name that is no key but is the GitHub name of one repository takes that key, so the repo: label names a repository the engine
  // runs; any other name is refused below, with the known keys.
  const repo = named && Array.isArray(adapters.repos) && !adapters.repos.includes(named) ? repoKeyOf(named, adapters.repoInfo) ?? named : named;
  // Its work stream: the stream:<id> label of the source outcome, or of the nearest outcome above it, as the repository is carried
  // (src/router.mjs places an outcome by it). A gate has none.
  const stream = t.kind === 'gate' ? null : t.stream ?? streamAbove(db, parent);
  // An audit ruled no pick is filed without that role, also when the round comes from its parent with the role named (src/roles.mjs noPick).
  const ruled = noPick(t, db.ticket(parent));
  const reviewed = !ruled && (asksOwner(t) || db.ticket(parent)?.roles?.includes('owner-review'));
  const given = ruled ? (t.roles ?? []).filter(r => r !== 'owner-review') : t.roles ?? [];
  const own = given.length ? given : reviewed && t.kind !== 'gate' ? ['owner-review'] : [];
  const engine = !session && t.kind !== 'gate';
  const roles = engine && !own.includes(ENGINE_ROLE) ? [...own, ENGINE_ROLE] : own;
  // line: the parent's Done-when line the child serves. Its key goes in the title, which is where the tie lives (a rebuilt
  // database reads it back); the line is also stored here, so it holds before the parent's lines have keys. An engine ticket under
  // an outcome always names one: its path's own, else engineLine.
  const line = Number.isInteger(t.line) && t.line >= 1 ? t.line : engine && under === undefined ? engineLine(db, parent) : null;
  const lineKey = line && !titleKeys(t.title).length ? db.lines(parent).find(l => l.line === line)?.key : null;
  if (lineKey) t.title = withKey(t.title, lineKey);
  // The filing check's own rules of one ticket (src/filing-check.mjs ticketFaults), on what this ticket states: a line its outcome
  // lacks, or a repository with no key in adapters.repos, is refused before any write. A gate, an outcome head and the engine's own
  // line ticket are not work of a line. Under another outcome (under), the line is that outcome's, read there.
  const work = t.kind !== 'gate' && t.job !== (adapters.tracker?.parentJob ?? 'review') && !ENGINE_LINE_TICKET.test(t.title ?? '');
  const holder = under === undefined && parent ? db.ticket(parent) : null;
  if (work) {
    const count = holder ? db.lines(parent).length || doneWhenDetail(holder.body).length : 0;
    const bad = ticketFaults({ id: t.title, line, repo }, { lines: count, repos: Array.isArray(adapters.repos) ? adapters.repos : null, stated: true });
    if (bad.length) throw Object.assign(new Error(`the filing check refuses "${t.title}": ${bad.map(f => f.text).join('; ')}`), { kind: 'refused', faults: bad });
  }
  // A link that would make outcomes wait on each other is left out, and the new ticket says why (src/ring.mjs ringOf).
  // A link to a ticket under another outcome is not made card to card: the link goes on the two outcomes (src/ring.mjs crossingOf),
  // the ticket is still filed, and says so. A lifted link onto an outcome above it is written after the ticket is.
  const rings = [], lifts = [];
  if (t.blockers?.length) {
    const head = x => x.id === '\0new' && t.job === (adapters.tracker?.parentJob ?? 'review');
    let all = [...db.tickets(), { id: '\0new', parent: place, title: t.title, blockers: [], stage: 'new' }];
    t.blockers = t.blockers.filter(b => {
      const ring = ringOf(all, '\0new', b);
      if (ring) rings.push(`not linked to wait on ${b}: ${ringText(ring).replaceAll('\0new', 'this ticket')}`);
      else all = all.map(x => (x.id === '\0new' ? { ...x, blockers: [...x.blockers, b] } : x));
      return !ring;
    });
    t.blockers = [...new Set(t.blockers.flatMap(b => {
      const link = crossingOf(all, '\0new', b, head), nit = link && home && (link.waiter === home || link.blocker === home);
      if (!link) return [b];
      rings.push(nit ? `this ticket and ${b} sit under different outcomes, and ${home} never takes an outcome link: the ticket under ${home} moves to the other outcome`
        : `${crossingText('this ticket', b, link).replaceAll('\0new', 'this ticket')}: the engine puts that link on`);
      if (link.waiter === '\0new') return [link.blocker];
      lifts.push(nit ? { ...link, to: b } : link);
      return [];
    }))];
  }
  // The tracker's read of the new ticket may carry its stage (Linear: To Do reads as ready): the stage is derived, never stored.
  const { refused: _r, unmapped: _u, stage: _s, ...made } = await adapters.tracker.create({ ...t, ...(repo ? { repo } : {}), ...(stream ? { stream } : {}), ...(roles.length ? { roles } : {}), parent: place, ...(under === undefined ? {} : { teamFrom: parent }), key });
  // The line is stored also on a ticket the tracker's create (or a pull that came first) already wrote.
  // The ticket row and the 'made' record go in together, so a retry finds the record or finds neither.
  db.tx(() => {
    const stored = db.ticket(made.id);
    if (!stored) db.upsertTicket({ title: t.title, body: t.body ?? null, parent: place, blockers: t.blockers ?? [], job: t.job ?? null, ...made, line, ...(roles.length ? { roles: [...new Set([...(made.roles ?? []), ...roles])] } : {}), source: adapters.tracker.name ?? db.ticket(parent)?.source ?? made.source ?? 'local' }, { by: 'engine' });
    else if ((line !== null && stored.line == null) || (engine && !(stored.roles ?? []).includes(ENGINE_ROLE)))
      db.upsertTicket({ id: stored.id, source: stored.source, ...(line !== null && stored.line == null ? { line } : {}), ...(engine ? { roles: [...new Set([...(stored.roles ?? []), ENGINE_ROLE])] } : {}) }, { by: 'engine' });
    for (const error of rings) db.addEntry({ ticket: made.id, kind: 'finding', key: `ring:${made.id}:${error}`, body: { error } });
    if (key && parent && !db.entries(parent, 'made').some(e => e.key === key)) db.addEntry({ ticket: parent, kind: 'made', key, body: { id: made.id } });
  });
  for (const l of lifts) {
    if (l.to) { // a nit moves to the other outcome and the wait is a ticket link there (src/wait-link.mjs)
      const p = planWait(db, db.tickets(), home, made.id, l.to, { parentJob: adapters.tracker?.parentJob }), at = db.ticket(p.link.waiter);
      if ((at.blockers ?? []).includes(p.link.blocker)) continue;
      if (p.problem) { db.addEntry({ ticket: made.id, kind: 'finding', key: `ring:${made.id}:${p.link.waiter}:${p.link.blocker}`, body: { error: `${p.link.waiter} not linked to wait on ${p.link.blocker}: ${p.problem}` } }); continue; }
      if (p.move) await applyMove(db, adapters.tracker, p.move, `${p.link.waiter} waits on ${p.link.blocker}`);
      await adapters.tracker.block?.(p.link.blocker, p.link.waiter);
      db.upsertTicket({ id: at.id, source: at.source, blockers: [...(at.blockers ?? []), p.link.blocker] }, { by: 'engine' });
      continue;
    }
    const cur = db.ticket(l.waiter);
    if (!cur || (cur.blockers ?? []).includes(l.blocker)) continue;
    const ring = ringOf(db.tickets(), l.waiter, l.blocker);
    if (ring) { db.addEntry({ ticket: made.id, kind: 'finding', key: `ring:${made.id}:${l.waiter}:${l.blocker}`, body: { error: `${l.waiter} not linked to wait on ${l.blocker}: ${ringText(ring)}` } }); continue; }
    await adapters.tracker.block?.(l.blocker, l.waiter);
    db.upsertTicket({ id: cur.id, source: cur.source, blockers: [...(cur.blockers ?? []), l.blocker] }, { by: 'engine' });
  }
  return made.id;
}
