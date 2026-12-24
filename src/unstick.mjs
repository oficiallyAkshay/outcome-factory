// Bad ticket data never waits in silence (owner, 2026-12-10). Two rules, plain code:
// 1. A ticket with no repository takes one as src/child.mjs repoFrom says (its "Repository:" line, its parent, the tickets that serve
//    its Done-when line, the tickets beside it), and the tracker ticket gets it as a repo:<name> label. With none, and only when it
//    would start otherwise, the owner is asked which one, the repository its text names suggested first; his answer is written as
//    the label too. A repository set after the ask (his label in the tracker, or a guess) closes the question with no answer.
//    The engine never splits a ticket by repository: the session that files it does (src/filing-check.mjs refuses two repo: labels).
//    A ticket with two repo: labels (a later hand edit in the tracker) is held with one reason that names them (src/router.mjs
//    holdReason), and is neither guessed nor asked for a repository. Children added by hand close a "which repository" question too:
//    its cause is gone.
// 2. An outcome with only parked tickets left in it can never finish: the owner is asked, once for that set, whether or not
//    other work waits on it. A ticket a person parked while it was in progress (src/hand-park.mjs) is not asked about for a day;
//    after that the question shows the newest comment written since the move and suggests leaving them parked.
// 3. An outcome no work stream holds (it sits in the catch-all, on a board with real streams) asks once which stream runs it, the live
//    streams as choices. His answer is written as its stream:<id> label; a stream label or repository added meanwhile closes the question.
// 4. A blocker that stopped for a reason other than a cancel (failed, gave up) asks once, on each ticket that waits on it: drop the
//    blocker, or keep waiting. A cancelled blocker never asks: it holds nothing (src/router.mjs holdReason).
// 5. Once, the open outcomes that have a Done-when line with no session ticket are named in one question (unfiledPass): the engine
//    no longer writes an outcome's first tickets, so each waits as "Not fully filed" until a session files them.
import { board, holdReason, mayMove, isGate, settled, cancelled, repoLabels, NO_REPO, NO_REPO_TEXT, NOT_FILED, UNKNOWN_REPO } from './router.mjs';
import { OPEN_RUN } from './stage.mjs';
import { unservedLines } from './filing-check.mjs';
import { modeOf, streamOf, withStream } from './lanes.mjs';
import { raise, titleBody } from './questions.mjs';
import { openCause, joinHold, labelsOf } from './cause.mjs';
import { holdsOf } from './holds.mjs';
import { repoFrom } from './child.mjs';
import { revertRepo } from './watch.mjs';
import { handParked, commentSince, HAND_QUIET_MS } from './hand-park.mjs';

const DROP = 'Drop it', NOW = 'Do them now', DROP_ALL = 'Drop them', KEEP = 'Leave them parked', UNBLOCK = 'Drop the blocker', WAIT = 'Keep waiting';
const open = t => !!t && !settled(t) && !['closed', 'cancelled'].includes(t.intent);
// A ticket whose text says it deletes, or cannot be undone: starting it is not the safe suggestion (owner ticket, 2026-12-22).
const LOSS = /\b(delet|wip(e|es|ed|ing)\b|purg|eras(e|es|ed|ing)\b|destroy|irreversib|permanently|force[- ]push)|can(no|')t be undone/i;
const lossy = t => LOSS.test(`${t.title ?? ''}\n${t.body ?? ''}`);

// Returns null when nothing has to be written or asked, so a quiet pass of the controller stays one synchronous step; else a promise.
export function unstick(db, L, adapters = {}, rules = {}) {
  const todo = [];
  const moving = applyAnswers(db, L, adapters, rules, todo);
  const all = db.tickets(), { byId, kids } = db.board(); // the board view of this ticket list: shared, read only
  const B = board(db, L, all);
  settleRepoAsks(db, byId, kids);
  if (rules.repos?.length) { repoRule(db, L, B, { byId, kids, all, moving }, adapters, rules, todo); unknownRepoRule(db, all, rules.repos); }
  streamRule(db, L, B, { byId, kids }, adapters, rules, todo);
  parkedRule(db, L, B, { byId, kids, all }, adapters, rules, todo);
  blockerRule(db, { byId, all }, adapters, rules, todo);
  labels(db, adapters, todo);
  streamLabels(db, adapters, todo);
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

// A stream the engine set (his answer, or a moved config list: a stream-set:<ticket>:<stream> note) goes to the tracker ticket as its stream:<id> label,
// once: the stream-label note marks it written, and a write that failed is tried again on the next pass. Until then the stored ticket
// keeps the label, so a pull that read the tracker before the write never moves the outcome back.
const STREAM_SET = 'stream-set:';
const streamSet = (id, stream) => `${STREAM_SET}${id}:${stream}`;
function streamLabels(db, adapters, todo) {
  const last = new Map();
  for (const e of db.keyed(STREAM_SET)) last.set(e.ticket, e.key.slice(streamSet(e.ticket, '').length));
  for (const [id, stream] of last) {
    const t = db.ticket(id), mark = `stream-label:${id}:${stream}`;
    if (!t || db.keyed(mark).some(x => x.key === mark)) continue;
    if (streamOf(t) !== stream) db.upsertTicket({ id, source: t.source, labels: withStream(t.labels, stream) }, { by: 'engine' });
    const done = () => db.addEntry({ ticket: id, kind: 'note', key: mark, body: { text: `The outcome now has the stream:${stream} label.` } });
    if (t.source === 'local' || !adapters.tracker?.setStream) { done(); continue; }
    todo.push(async () => { await adapters.tracker.setStream(id, stream); done(); });
  }
}

// The outcomes an earlier config listed in its streams (src/config.mjs takeStreamLists), each written once as its stream:<id> label.
// An outcome that already has a stream label keeps it; one the engine does not hold is left out. The stored labels are written first,
// then `drop` takes the lists out of the file, so no outcome is unplaced in between. Returns { n, of }: labelled, and listed.
export function moveStreamLists(db, lists = {}, drop = () => {}) {
  const of = Object.values(lists).flat().length;
  if (!of) return { n: 0, of };
  let n = 0;
  for (const [stream, ids] of Object.entries(lists)) for (const id of ids) {
    const t = db.ticket(id);
    if (!t || streamOf(t)) continue;
    db.tx(() => {
      db.upsertTicket({ id, source: t.source, labels: withStream(t.labels, stream) }, { by: 'engine' });
      db.addEntry({ ticket: id, kind: 'note', key: streamSet(id, stream), body: { text: `Moved from the config's ${stream} list to a stream:${stream} label.` } });
    });
    n++;
  }
  drop();
  return { n, of };
}

// Rule 3. The catch-all holds what no stream holds; on a board with real streams nothing waits there without the question.
function streamRule(db, L, B, idx, adapters, rules, todo) {
  const catchAll = L.lanes.find(l => l.catchAll)?.id, live = L.lanes.filter(l => !l.catchAll && modeOf(l) === 'live');
  if (!catchAll || !live.length) return;
  const asks = id => db.keyed(`unstick:${id}:`).filter(e => e.key.endsWith(':stream')).map(e => Number(e.key.split(':').at(-2)));
  for (const p of B.place.values()) {
    const t = idx.byId.get(p.id), q = t && db.openQuestion(t.id);
    // Placed since it was asked (a label or a repository added in the tracker): the question closes with no answer needed.
    if (p.lane !== catchAll) {
      if (q && asks(t.id).includes(q.round)) db.tx(() => {
        db.addEntry({ ticket: t.id, kind: 'note', round: q.round, key: `settled:${t.id}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: the outcome is in the ${p.lane} work stream now.` } });
        db.addEntry({ ticket: t.id, kind: 'note', key: `unstuck:${t.id}:${q.round}`, body: { text: `Settled: ${p.lane}` } });
        db.refreshStage(t.id);
      });
      continue;
    }
    // An outcome: a head with children, or one filed to be reviewed. A loose work ticket is asked for its repository instead (rule 1).
    if (!t || p.done || !open(t) || t.intent === 'held' || isGate(t) || !(idx.kids.has(t.id) || t.job === (adapters.tracker?.parentJob ?? 'review'))) continue;
    // Asked once: an open question waits, and an answer that named no stream is his to stand by.
    if (q || asks(t.id).some(r => !db.keyed(`settled:${t.id}:${r}`).some(x => x.key === `settled:${t.id}:${r}`))) continue;
    const named = namedRepos(t, live.flatMap(l => l.values ?? []));
    const hint = live.find(l => named.some(r => (l.values ?? []).includes(r)));
    const choices = [...(hint ? [hint] : []), ...live.filter(l => l !== hint)];
    todo.push(() => put(db, t.id, 'stream', '', {
      ...titleBody(`Which work stream runs "${t.title}"?`, 'Which work stream runs this?', `No work stream holds it, so it sits in ${catchAll} and does not run. Pick the stream that runs it. A stream:<id> label added in the tracker also closes this question.`),
      choices: choices.map(l => ({ label: l.id, description: `The outcome gets the stream:${l.id} label and runs in ${l.id}.` })),
      suggestion: choices[0].id,
      evidence: `${t.id} has no stream: label${p.home ? `, and its repository ${p.home} is in no work stream` : ' and no repo: label'}.${hint ? ` Its text names ${named.join(', ')}.` : ''}`,
    }, adapters, rules));
  }
}

// The repositories a ticket's title and text name, each as a whole name (api, not web-api), the one named first in the text first:
// a "Repository:" line at the top beats a name the text mentions in passing further down.
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const namedRepos = (t, repos) => {
  const text = `${t.title ?? ''}\n${t.body ?? ''}`;
  const at = r => text.search(new RegExp(`(^|[^\\w.-])${escape(r)}(?![\\w-])`, 'i'));
  return repos.filter(r => at(r) >= 0).sort((a, b) => at(a) - at(b));
};

// An open "which repository" question on a ticket that now has a repository, or child tickets (an outcome, whose children carry the
// repositories), closes with a note saying why: its cause is gone.
function settleRepoAsks(db, byId, kids) {
  for (const id of db.openQuestionIds()) {
    const t = byId.get(id), n = kids.get(id)?.length ?? 0, q = t?.repo || n ? db.openQuestion(id) : null;
    if (!q || !db.keyed(`unstick:${id}:${q.round}:repo`).length) continue;
    const why = t.repo ? `the ticket now has the repo:${t.repo} label` : `it now has ${n} child ticket${n === 1 ? '' : 's'}, so it is an outcome and its children name the repositories`;
    db.tx(() => {
      db.addEntry({ ticket: id, kind: 'note', round: q.round, key: `settled:${id}:${q.round}`, body: { text: `Question ${q.round} is closed with no answer needed: ${why}.` } });
      db.addEntry({ ticket: id, kind: 'note', key: `unstuck:${id}:${q.round}`, body: { text: `Settled: ${t.repo ? `repo:${t.repo}` : 'children'}` } });
      db.refreshStage(id);
    });
  }
}

function repoRule(db, L, B, idx, adapters, rules, todo) {
  const parentJob = adapters.tracker?.parentJob ?? 'review';
  for (const t of idx.all) {
    if (t.repo || isGate(t) || !open(t) || idx.kids.has(t.id) || idx.moving.has(t.id) || t.job === parentJob) continue;
    // Two repo: labels: held by src/router.mjs holdReason with a reason naming them; no guess and no question picks one of them.
    if (repoLabels(t).length > 1) continue;
    // An outcome (a head: children, or the parent job) never gets a guessed repository: with no repo label it sits in the catch-all lane.
    if (!t.job) continue;
    // A revert runs where the pull request it reverts was merged; a revert filed with none (before src/watch.mjs gave it one) takes it here.
    const reverts = revertRepo(db, t), found = reverts ?? guessRepo(t, idx, rules.repos);
    if (found) {
      db.upsertTicket({ id: t.id, source: t.source, repo: found }, { by: 'engine' });
      db.addEntry({ ticket: t.id, kind: 'note', key: `repo-guess:${t.id}`, body: { text: reverts ? `No repo label: taken as ${found}, the repository of the pull request it reverts.` : `No repo label: taken as ${found}, from its text, its parent or the tickets beside it.` } });
      continue;
    }
    // Parked by one flag at once, before the question (src/router.mjs holdReason reads it): an owed tracker write ahead of the ask
    // that hangs must not leave the ticket free to start with no repository. A repository lifts it.
    db.addEntry({ ticket: t.id, kind: 'note', key: NO_REPO(t.id), body: { text: NO_REPO_TEXT } });
    const hold = holdReason(db, t);
    if ((hold !== null && hold.code !== 'norepo') || !mayMove(t, B, L)) continue;
    let top = t;
    for (let hops = 0; idx.byId.get(top.parent) && hops < 50; hops++) top = idx.byId.get(top.parent);
    const near = new Set();
    const walk = x => { if (x.repo && rules.repos.includes(x.repo)) near.add(x.repo); for (const k of idx.kids.get(x.id) ?? []) walk(k); };
    walk(top);
    const named = namedRepos(t, rules.repos);
    // With nothing named and nothing near, the repositories of the outcome's own work stream (never a question with Drop it alone).
    const lane = L.lanes.find(l => l.id === B.route(top));
    const streamRepos = (lane?.values ?? []).filter(r => rules.repos.includes(r));
    const choices = [...new Set([...named, ...[...near].sort(), ...streamRepos])].slice(0, 3);
    todo.push(() => put(db, t.id, 'repo', '', {
      ...titleBody(`Which repository is "${t.title}" for?`, 'Which repository is this ticket for?', 'It has no repo label, so it cannot start. Pick one or type its name. A repo label added in the tracker also closes this question.'),
      choices: [...choices.map(label => ({ label, description: `The ticket gets the repo:${label} label and starts in ${label}.` })), { label: DROP, description: 'The ticket is cancelled and never starts.' }],
      suggestion: choices[0] ?? 'Type the repository name',
      evidence: [named.length ? `Its text names ${named.join(', ')}.` : '', near.size ? `Other tickets of ${top.id} use ${[...near].sort().join(', ')}.` : `No ticket of ${top.id} names a repository.`].filter(Boolean).join(' '),
    }, adapters, rules));
  }
}

// An open work ticket whose one repo: label names no repository of the engine has no job and would wait with "no job is set". It says
// so on its card with the known names (a flag the router reads), and raises one alarm (the same key, so a repeat pass adds none).
// The label made known, or changed to a known name, or the ticket closed, clears both.
function unknownRepoRule(db, all, repos) {
  const bad = new Set();
  for (const t of all) {
    if (t.job || !t.repo || repos.includes(t.repo) || isGate(t) || !open(t) || repoLabels(t).length !== 1) continue;
    bad.add(`unknownrepo:${t.id}`);
    const text = `held: repo:${t.repo} is no repository of the engine. Known: ${repos.join(', ')}. Change the label to one of them`;
    const key = UNKNOWN_REPO(t.id, t.repo);
    if (!db.keyed(key).some(e => e.key === key)) db.addEntry({ ticket: t.id, kind: 'note', key, body: { text } });
    if (!db.alarmed(`unknownrepo:${t.id}`).count) db.alarm({ key: `unknownrepo:${t.id}`, ticket: t.id, text: `${t.id}: ${text}` });
  }
  for (const a of db.alarms()) if (a.key.startsWith('unknownrepo:') && !bad.has(a.key)) db.clearAlarm(a.key);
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
  // Each ticket's leaves read tickets only, so the board view keeps them until a ticket changes (a tick on a live-size board spent a
  // sixth of its time walking them again).
  const view = db.board?.();
  const memo = view?.byId === idx.byId ? (view.leaves ??= new Map()) : new Map();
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
    // Parked by hand: nothing is asked until a day has passed since the newest such move (his own work is under way elsewhere).
    const byHand = new Map(leaves.map(l => [l, handParked(db, idx.byId.get(l))]).filter(([, at]) => at !== null));
    if ([...byHand.values()].some(at => db.now() - at < HAND_QUIET_MS)) continue;
    const behind = idx.all.filter(t => open(t) && t.id !== id && !under(t.id, id, idx) && [...leavesOf(t.id, idx, memo)].some(l => leaves.includes(l))).length;
    const risky = leaves.filter(l => lossy(idx.byId.get(l)));
    const warn = risky.length ? [`${risky.join(', ')} ${risky.length === 1 ? 'deletes' : 'delete'} data or cannot be undone, so the suggestion is to leave them parked.`] : [];
    todo.push(async () => {
      const said = new Map();
      for (const [l, at] of byHand) { const c = await commentSince(db, l, at, adapters.tracker); if (c?.text) said.set(l, c.text); }
      const line = l => {
        const at = byHand.get(l), c = said.get(l);
        return `- ${l}: ${idx.byId.get(l).title}${at === undefined ? '' : ' (parked by hand)'}${c ? `\n  Comment since: "${c.replace(/\s+/g, ' ').trim().slice(0, 300)}"` : ''}`;
      };
      await put(db, id, 'parked', set, {
        ...titleBody(`Start the parked tickets of "${x.title}"?`, 'Start the parked tickets of this outcome?', [`Only parked tickets are left in "${x.title}", so it cannot finish.${behind ? ` ${behind} ticket${behind === 1 ? '' : 's'} wait${behind === 1 ? 's' : ''} behind it.` : ''}${byHand.size ? ` ${byHand.size === leaves.length ? (leaves.length === 1 ? 'It was' : 'They were') : `${byHand.size} of them were`} parked by hand after work began.` : ''}`,
          ...leaves.slice(0, 8).map(line), ...(leaves.length > 8 ? [`- and ${leaves.length - 8} more`] : []), ...warn].join('\n')),
        choices: [{ label: NOW, description: `They move to To Do and start.${byHand.size ? ' A ticket parked by hand may then be built twice.' : ''}` }, { label: DROP_ALL, description: `They are cancelled${behind ? ', and the waiting work goes on' : ''}.` }, { label: KEEP, description: 'Nothing changes. Not asked again for these.' }],
        suggestion: byHand.size || risky.length ? KEEP : NOW, evidence: `Parked: ${leaves.join(', ')}${byHand.size ? `. Parked by hand while in progress: ${[...byHand.keys()].join(', ')}` : ''}${risky.length ? `. Deletes or cannot be undone: ${risky.join(', ')}` : ''}`,
      }, adapters, rules);
    });
  }
}

// A blocker that stopped and was not cancelled holds its waiter until the owner says: one question for each pair, never again for it.
// A question whose blocker moved on before he answered (cancelled, reopened, done) needs no answer and is closed.
// Only a failure raises it: the blocker is stopped and its latest ended run failed. A blocker with no ended run, or whose run was
// cancelled (paused, withdrawn, stopped by a person), is never asked about.
export const latestEnded = (db, id) => db.runsOf(id).filter(r => !OPEN_RUN.includes(r.state)).sort((a, b) => (a.ended ?? 0) - (b.ended ?? 0)).at(-1) ?? null;
export const failedBlocker = (db, id, x) => !!x && x.stage === 'stopped' && !cancelled(x) && latestEnded(db, id)?.state === 'failed';
function blockerRule(db, idx, adapters, rules, todo) {
  const stuckOn = (x, id) => failedBlocker(db, id, x);
  for (const e of db.keyed('unstick:')) {
    if (!e.key.endsWith(':blocker')) continue;
    const round = Number(e.key.split(':').at(-2)), q = db.openQuestion(e.ticket);
    if (q?.round !== round || stuckOn(idx.byId.get(setOf(e)), setOf(e)) && (idx.byId.get(e.ticket)?.blockers ?? []).includes(setOf(e))) continue;
    db.addEntry({ ticket: e.ticket, kind: 'note', round, key: `settled:${e.ticket}:${round}`, body: { text: `Question ${round} is closed with no answer needed: ${setOf(e)} no longer holds it.` } });
    db.refreshStage(e.ticket);
  }
  for (const t of idx.all) {
    if (!t.blockers?.length || !['new', 'ready'].includes(t.stage) || !open(t) || t.intent === 'held' || db.openQuestion(t.id)) continue;
    const b = (t.blockers ?? []).find(id => stuckOn(idx.byId.get(id), id) && !db.keyed(`unstick:${t.id}:`).some(e => e.key.endsWith(':blocker') && setOf(e) === id));
    if (!b) continue;
    const x = idx.byId.get(b);
    // A fix ticket the engine filed for a failed step that itself stopped holds nothing: the blocker comes off and the step runs again. No question.
    if (db.keyed('diagnose:').some(e => e.kind === 'made' && e.body?.id === b)) {
      todo.push(async () => {
        try { if (t.source !== 'local') await adapters.tracker?.unblock?.(b, t.id); } catch { return; }
        const cur = db.ticket(t.id);
        db.upsertTicket({ id: cur.id, source: cur.source, blockers: (cur.blockers ?? []).filter(y => y !== b) }, { by: 'engine' });
        db.addEntry({ ticket: t.id, kind: 'note', key: `fix-released:${t.id}:${b}`, body: { text: `The fix ${b} stopped, so it no longer holds ${t.id}. The step runs again.` } });
      });
      continue;
    }
    const why = 'its last run failed';
    todo.push(() => put(db, t.id, 'blocker', b, {
      ...titleBody(`Drop the blocker ${b} "${x.title}", or keep waiting?`, `Drop the blocker ${b}, or keep waiting?`, `"${t.title}" waits on ${b} "${x.title}", which stopped: ${why}.`),
      choices: [{ label: UNBLOCK, description: `It no longer waits on ${b} and can start on the next tick.` }, { label: WAIT, description: `Nothing changes: it starts only when ${b} is done. Not asked again for ${b}.` }],
      suggestion: WAIT, evidence: `${b} is stopped: ${why}. ${t.id} has it as a blocker.`,
    }, adapters, rules, { kind: 'blocker', key: b }));
  }
}

// The mark of a question these rules asked: key unstick:<ticket>:<round>:<repo|parked|blocker>, and for parked the tickets (for blocker the blocker) in its words.
const setOf = e => e.body.text.split(': ')[1] ?? '';

// cause: one cause raises one question (src/cause.mjs). A ticket whose cause another ticket's open question has joins it; one whose
// cause an earlier answer settled as "Keep waiting", with the blocker unchanged since, takes that answer. Nothing is asked then.
// The look and the ask run in one tick with no wait between them, so waiters met together make one question.
async function put(db, ticket, what, set, q, adapters, rules, cause = null) {
  if (db.openQuestion(ticket)) return;
  const mark = round => db.addEntry({ ticket, kind: 'note', key: `unstick:${ticket}:${round}:${what}`, body: { text: `Asked about a stopped blocker: ${set}` } });
  const joined = cause && db.tx(() => {
    const kept = keptWaiting(db, set);
    if (kept) { mark(0); return true; }
    const j = openCause(db, ticket, cause, { cls: 'other', labels: labelsOf(q.choices) });
    if (!j) return false;
    mark(0);
    joinHold(db, ticket, j, `The same blocker ${set} holds ${j.ticket}. This ticket waits on question ${j.round} there and takes its answer.`);
    return true;
  });
  if (joined) return;
  const round = await raise(db, ticket, { quoted: true, class: 'other', ...q, ...(cause ? { cause } : {}) }, adapters, rules);
  db.addEntry({ ticket, kind: 'note', key: `unstick:${ticket}:${round}:${what}`, body: { text: what === 'blocker' ? `Asked about a stopped blocker: ${set}` : set ? `Asked about parked tickets: ${set}` : what === 'stream' ? 'Asked which work stream' : 'Asked which repository' } });
}

// The owner answered "Keep waiting" for this blocker on another ticket, and the blocker has not run since: a new waiter takes that answer.
function keptWaiting(db, b) {
  for (const e of db.keyed('unstick:')) {
    if (!e.key.endsWith(':blocker') || setOf(e) !== b) continue;
    const a = db.entries(e.ticket, 'answer').find(x => x.round === Number(e.key.split(':').at(-2)));
    if (a?.body.choice === WAIT && !db.runsOf(b).some(r => (r.ended ?? r.started ?? 0) > a.at)) return true;
  }
  return false;
}

// An answered question of these rules takes effect once. A repository is set at once, so this same pass sees it; a tracker
// ticket's new intent is a status the push writes and reads back (db.setIntent), and its tickets are returned so the rules do
// not ask about them again meanwhile.
function applyAnswers(db, L, adapters, rules, todo) {
  const moving = new Set();
  for (const e of db.keyed('unstick:')) {
    const [round, what] = e.key.split(':').slice(-2);
    const done = `unstuck:${e.ticket}:${round}`;
    if (db.keyed(done).length) continue;
    const a = db.entries(e.ticket, 'answer').find(x => x.round === Number(round));
    if (!a) continue;
    const said = `${a.body.choice ?? ''} ${a.body.text ?? ''}`.trim();
    const mark = () => db.addEntry({ ticket: e.ticket, kind: 'note', key: done, body: { text: `Answered: ${said}` } });
    // Drop the blocker: the tracker that owns the ticket takes the relation off first (as the graph does), then the local copy. A
    // failed write is tried again on the next pass. Any other answer keeps it waiting.
    // A stream named in his answer becomes the outcome's stream:<id> label (written to the tracker by streamLabels).
    if (what === 'stream') {
      const stream = L.lanes.find(l => !l.catchAll && said.split(/[\s,:]+/).includes(l.id))?.id, t = db.ticket(e.ticket);
      if (stream && t) db.tx(() => {
        db.upsertTicket({ id: t.id, source: t.source, labels: withStream(t.labels, stream) }, { by: 'engine' });
        db.addEntry({ ticket: t.id, kind: 'note', key: streamSet(t.id, stream), body: { text: `Set to the ${stream} work stream by the owner's answer.` } });
      });
      mark();
      continue;
    }
    if (what === 'blocker') {
      const b = setOf(e), t = db.ticket(e.ticket);
      if (a.body.choice !== UNBLOCK || !t) { mark(); continue; }
      // One answer applies to every ticket the question holds.
      const held = holdsOf(db, e.ticket, Number(round)).map(id => db.ticket(id)).filter(Boolean);
      todo.push(async () => {
        for (const w of held) {
          try { if (w.source !== 'local') await adapters.tracker?.unblock?.(b, w.id); } catch { return; }
        }
        for (const w of held) {
          const cur = db.ticket(w.id);
          db.upsertTicket({ id: cur.id, source: cur.source, blockers: (cur.blockers ?? []).filter(x => x !== b) }, { by: 'engine' });
        }
        mark();
      });
      continue;
    }
    const intent = what === 'parked' && a.body.choice === NOW ? 'open'
      : (what === 'parked' && a.body.choice === DROP_ALL) || a.body.choice === DROP ? 'cancelled' : null;
    if (!intent) {
      // The first repository his answer names sets it (one ticket runs in one repository; it is never split here).
      const repo = what === 'repo' && said.split(/[\s,:]+/).find(w => (rules.repos ?? []).includes(w));
      if (repo) {
        db.upsertTicket({ id: e.ticket, source: db.ticket(e.ticket).source, repo }, { by: 'engine' });
        db.addEntry({ ticket: e.ticket, kind: 'note', key: `repo-guess:${e.ticket}`, body: { text: `No repo label: set to ${repo} by the owner's answer.` } });
      }
      mark();
      continue;
    }
    const ids = what === 'parked' ? setOf(e).split(',').filter(id => db.ticket(id)?.intent === 'held') : [e.ticket];
    for (const id of ids) moving.add(id);
    // A Drop it or Drop them answer is a person's cancel: the answer is the record of the act (src/status-write.mjs).
    for (const id of ids) db.setIntent(id, intent, adapters.tracker?.name, intent === 'cancelled' ? { cause: 'person', by: `answer:${e.ticket}:${round}` } : null);
    mark();
  }
  return moving;
}

// Rule 5, once on a board: the open outcomes with a line no session ticket serves, named in one question on the first of them. The
// engine writes no ticket for them. Returns the ids named; [] when there are none or the pass already ran.
export const UNFILED_KEY = 'unfiled-named';
export async function unfiledPass(db, adapters = {}, rules = {}) {
  if (db.kv(UNFILED_KEY) !== null) return [];
  const kids = db.board?.().kids ?? new Map(db.tickets().map(t => [t.id, db.children(t.id)]));
  const named = db.tickets().filter(t => t.job === 'review' && open(t) && !isGate(t))
    .map(t => ({ t, lines: unservedLines(db.lines(t.id), kids.get(t.id) ?? []) })).filter(x => x.lines.length);
  db.kv(UNFILED_KEY, JSON.stringify(named.map(x => x.t.id)));
  if (!named.length) return [];
  const n = named.length, list = named.slice(0, 20).map(x => `- ${x.t.id} "${x.t.title ?? ''}": line${x.lines.length > 1 ? 's' : ''} ${x.lines.join(', ')}`);
  const label = 'I will file their tickets';
  await raise(db, named[0].t.id, {
    quoted: true, class: 'owner',
    text: `File the session tickets for ${n === 1 ? 'this open outcome' : `${n} open outcomes`} with an empty line?`,
    body: [`The engine no longer writes an outcome's first tickets. ${n === 1 ? 'This outcome has' : 'These outcomes have'} a Done-when line with no session ticket, so ${n === 1 ? 'it starts' : 'they start'} nothing and ${n === 1 ? 'reads' : 'read'} "${NOT_FILED}":`, ...list, ...(n > 20 ? [`- and ${n - 20} more`] : [])].join('\n'),
    choices: [{ label, description: `Each one stays "${NOT_FILED}" and starts no run until a session files a ticket for each empty line.` }],
    suggestion: label, evidence: named.map(x => `${x.t.id}: no session ticket for line ${x.lines.join(', ')}`),
  }, adapters, rules);
  return named.map(x => x.t.id);
}
