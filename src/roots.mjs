// Root commits: a branch whose history starts anywhere the remote main's history does not start is old history (the repository was made
// again from one clean commit; a clone made earlier still holds branches of the old one). Nothing of it is pushed. The check reads the
// roots of the remote's main fresh, and fails closed: a main that cannot be read stops the push.
// `git` is (...args) => Promise<string>; every ref is read through it, so one check serves every machine.

// Branches that may have a root of their own (config key ownRootBranches on the repository; this list when the key is not set).
export const OWN_ROOT_BRANCHES = ['badges'];

const short = ref => String(ref).replace(/^refs\/(?:heads|remotes\/[^/]+)\//, '');
export const ownRoot = (branch, own = OWN_ROOT_BRANCHES) => (own ?? OWN_ROOT_BRANCHES).includes(short(branch));

export async function rootsOf(git, ref) {
  const out = String(await git('rev-list', '--max-parents=0', ref)).split('\n').map(s => s.trim()).filter(Boolean);
  return new Set(out);
}

// The roots of `ref` that `main` does not have. A ref or main that cannot be read throws: the caller never pushes on a failed read.
export async function foreignRoots(git, ref, main) {
  const [mine, theirs] = await Promise.all([rootsOf(git, ref), rootsOf(git, main)]);
  if (!theirs.size) throw new Error(`the roots of ${main} cannot be read`);
  return [...mine].filter(r => !theirs.has(r));
}

// The error of a remote main that could not be read. A network fault (the remote could not be reached) is short: a later try
// clears it, so it is transient and never a refusal that stops the ticket or asks the owner (live: OSS-4727, port 443 unreachable).
// Any other unreadable main stays a refusal.
// `short` is the engine's isShortFault, passed in so this file stays a leaf (adapters import it).
export function mainUnread(branch, e, short = () => false) {
  const text = `push of ${branch} refused: the remote main cannot be read (${String(e?.message ?? e).slice(0, 200)}), so nothing was pushed`;
  return short(e) ? Object.assign(new Error(text), { kind: 'transient' }) : Object.assign(new Error(text), { kind: 'refused', faultCause: 'remote-main-unread' });
}

// Throws a refused error (kind 'refused', oldHistory true) when the branch has a root the remote main lacks, and a refused one when
// main cannot be read. `main` is the remote's main as fetched just now. A branch named in `own` is not checked.
export async function checkRoots(git, { branch, commit, main, own, short: isShort }) {
  if (ownRoot(branch, own)) return;
  let extra;
  try { extra = await foreignRoots(git, commit, main); }
  catch (e) { throw mainUnread(branch, e, isShort); }
  if (extra.length) throw Object.assign(new Error(`push of ${branch} refused: its history starts at ${extra.slice(0, 3).map(r => r.slice(0, 12)).join(', ')}, where ${short(main)} of the remote does not start (old history), so nothing was pushed; start again from the remote main`), { kind: 'refused', oldHistory: true });
}

// Moves every local branch and remote-tracking branch of old history out of refs/heads and refs/remotes (to refs/old-history/), so
// no run starts from one. The remote's own main ref and a branch another worktree holds stay. Returns the names moved.
export async function retireOldHistory(git, { main, own }) {
  const list = String(await git('for-each-ref', '--format=%(refname) %(objectname) %(worktreepath)', 'refs/heads', 'refs/remotes')).split('\n').filter(Boolean);
  const theirs = await rootsOf(git, main);
  if (!theirs.size) throw new Error(`the roots of ${main} cannot be read`);
  const moved = [];
  for (const line of list) {
    const [ref, sha, tree] = line.split(' ');
    if (ref === main || tree || /\/HEAD$/.test(ref) || ownRoot(ref, own)) continue;
    const roots = await rootsOf(git, sha).catch(() => null);
    if (!roots || ![...roots].some(r => !theirs.has(r))) continue;
    await git('update-ref', `refs/old-history/${ref.replace(/^refs\//, '')}`, sha);
    await git('update-ref', '-d', ref);
    moved.push(short(ref));
  }
  return moved;
}

// The one plain line a ticket gets after a refusal of old history.
export const oldHistoryLine = moved => `The clone held ${moved.length ? `${moved.length} branch${moved.length > 1 ? 'es' : ''} of the old history of this repository` : 'a branch of the old history of this repository'}. The engine pushed none of it, moved ${moved.length > 1 ? 'them' : 'it'} out of the branches, and started this run again from the remote main.`;
