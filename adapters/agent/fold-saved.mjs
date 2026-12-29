// The saved commits of a stopped run (save-work.mjs, message BOARD_WIP) never go out as they are. Before the first push of a branch
// that holds some, each is folded into the commit after it (the graft dropUnfinished uses, ./remote.mjs): the files stay, the commit
// goes. A saved commit at the tip is written again with the ticket's title as its message. Nothing moves here: the caller reads the
// new commits (the outbound screen), then moves its branch to `tip`, and writes `stands` on the ticket's `saved:` entries.
import { BOARD_WIP } from './save-work.mjs';
import { BOARD_NAME, BOARD_EMAIL } from './worktree.mjs';

// git(args): the output of git as text, failing on a non-zero exit. tip: the head to fold. main: the ref of the remote main.
// remoteTip: the head the remote branch holds, or null: a commit it holds is pushed already and is never folded.
// Returns null when no commit is to fold, else { from, tip, stands }: stands = { <saved commit>: the commit that stands for it }.
export async function foldSaved({ git, tip, main, remoteTip = null, title }) {
  const g = (...a) => git(a).then(o => String(o).trim());
  const rows = (await g('log', '--first-parent', '--reverse', '--format=%H%x00%P%x00%s', `${main}..${tip}`, ...(remoteTip ? ['--not', remoteTip] : [])))
    .split('\n').filter(Boolean).map(l => l.split('\0'));
  const saver = ([, p, s]) => s === BOARD_WIP && p.trim() && !p.trim().includes(' ');
  if (!rows.some(saver)) return null;
  const map = new Map(), stands = {};
  let pending = [];
  for (const row of rows) {
    const [id, p] = row, parents = p.trim().split(' ').filter(Boolean), next = parents.map(x => map.get(x) ?? x);
    const own = saver(row);
    if (own && id !== tip) { map.set(id, next[0]); pending.push(id); continue; }
    let made = id;
    if (own) made = await g('-c', `user.name=${BOARD_NAME}`, '-c', `user.email=${BOARD_EMAIL}`, '-c', 'commit.gpgsign=false', 'commit-tree', `${id}^{tree}`, '-p', next[0], '-m', title);
    else if (next.some((x, i) => x !== parents[i])) {
      try { await g('replace', '-f', '--graft', id, ...next); made = await g('rev-parse', `refs/replace/${id}`); }
      finally { await g('replace', '-d', id).catch(() => {}); }
    }
    if (made !== id) map.set(id, made);
    for (const s of pending) stands[s] = made;
    pending = [];
    if (own) stands[id] = made;
  }
  const to = map.get(tip) ?? tip;
  if (await g('rev-parse', `${to}^{tree}`) !== await g('rev-parse', `${tip}^{tree}`)) throw new Error('the folded branch does not hold the same files as the branch');
  return { from: tip, tip: to, stands };
}

// The new ids go on every `saved:` entry of the ticket (the commits and the head), and `folded` lists what each saved commit became:
// the ancestor check and the missing-commit alarm read them.
export function recordFolded(db, ticket, stands) {
  if (!db?.rewriteEntry || !db.entries || !Object.keys(stands ?? {}).length) return 0;
  let n = 0;
  for (const e of db.entries(ticket, 'saved')) {
    const body = { ...e.body };
    const to = c => stands[c] ?? c;
    const commits = [...new Set((body.commits ?? []).map(to))];
    const mine = Object.keys(stands).filter(c => (body.commits ?? []).includes(c) || body.head === c);
    if (!mine.length) continue;
    body.commits = commits;
    if (body.head) body.head = to(body.head);
    body.folded = { ...(body.folded ?? {}), ...Object.fromEntries(mine.map(c => [c, stands[c]])) };
    db.rewriteEntry(e.key, body);
    n++;
  }
  return n;
}

// A branch that was written again (the saver's commit taken off, a rebase at a start) moves every saved commit of the ticket with it:
// now(id) = the commit that stands for `id`. Every saved entry that names a moved commit gets the new id (recordFolded).
export function recordMoved(db, ticket, now) {
  if (!db?.entries || typeof now !== 'function') return 0;
  const stands = {};
  for (const e of db.entries(ticket, 'saved')) for (const c of [...(e.body.commits ?? []), e.body.head]) if (c && now(c) !== c) stands[c] = now(c);
  return recordFolded(db, ticket, stands);
}
