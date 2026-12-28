// A public repository of the engine's list must count its clones and show the count: one alarm line per repository, keyed
// clonometer:<owner/name>, up while the counter or its badge is missing or the counter's last finished run failed. The next read
// that finds the counter, the badge and a good run clears it. Forks, archived and private repositories are not asked.
// The repositories come from GitHub's lists of the public ones of the signed-in user and of the organizations that user owns, read through the GitHub kernel the caller hands in.
// This file stays a leaf (adapters/github.mjs imports it), so it imports no kernel. The facts come from the hub (adapters/github.mjs counterFacts); this file only judges them.

export const CLONOMETER_ACTION = 'oficiallyAkshay/clonometer';
export const TOKEN_SECRET = 'TRAFFIC_TOKEN';
export const BADGE_FILE = 'badges/clones.json';
// A workflow runs the counter when it names the action by owner, or by the owner of its own repository (a checkout of the action, then a local use).
export const runsCounter = text => String(text ?? '').includes(CLONOMETER_ACTION) || /\$\{\{\s*github\.repository_owner\s*\}\}\/clonometer\b/.test(String(text ?? ''));
export const alarmKey = slug => `clonometer:${String(slug).toLowerCase()}`;

// facts: { visibility, fork, archived, workflows: [{ path, conclusion }], readme } -> the one sentence of the fault, or null.
// A workflow in facts runs the counter action; conclusion is the last finished run's result, null when none finished; before is the result of the run ahead of it.
// The counter runs every six hours and a run now and then fails on a one-off GitHub answer, so one failure after a good run is no fault: it needs two in a row.
// A counter that was added within the last schedule period (six hours, and an hour of slack) has had no turn to run yet: `since` is the time of the commit that added its workflow file.
export const FIRST_RUN_GRACE = 7 * 3600_000;
const waiting = (w, now) => !w.conclusion && Date.parse(w.since) > now - FIRST_RUN_GRACE;
export function judge(f, now = Date.now()) {
  if (!f || f.visibility !== 'public' || f.fork || f.archived) return null;
  const flows = f.workflows ?? [];
  const faults = [];
  if (!flows.length) faults.push('no workflow runs the counter on the default branch');
  else if (!flows.some(w => w.conclusion)) { if (!flows.some(w => waiting(w, now))) faults.push('the counter has no finished run'); }
  else if (flows.every(w => !w.conclusion || (w.conclusion === 'failure' && w.before !== 'success'))) faults.push(f.tokenMissing ? `the last finished run of the counter failed because the repository has no ${TOKEN_SECRET} secret: add it` : 'the last finished run of the counter failed');
  if (!String(f.readme ?? '').includes(BADGE_FILE)) faults.push(`the README does not read ${BADGE_FILE}`);
  return faults.length ? `${faults.join('; ')}` : null;
}

// The owner's public, non-fork, non-archived repositories, read from GitHub in one call: slugs. A failed read throws.
export async function listPublic(owner, kernel) {
  const out = await kernel.gh(['repo', 'list', owner, '--visibility', 'public', '--source', '--no-archived', '--json', 'nameWithOwner', '--limit', '1000'], { timeout: 120_000, own: true });
  const rows = JSON.parse(out);
  if (!Array.isArray(rows)) throw new Error('GitHub gave no repository list');
  return rows.map(r => String(r?.nameWithOwner ?? '')).filter(Boolean);
}

// The public repositories of the signed-in GitHub user and of each organization that user owns (an owner's role, not a member's):
// { slugs, whole }. No signed-in user: null. A failed list of the user's own throws. An organization read that fails (a token with no
// right to see them) gives the rest with whole: false, so the caller clears nothing it did not see.
export async function listOwned(kernel) {
  const login = String((await kernel.get('user', { timeout: 60_000 })).body?.login ?? '').trim();
  if (!login) return null;
  const slugs = await listPublic(login, kernel);
  let whole = true;
  try {
    const rows = (await kernel.get('user/memberships/orgs?state=active&per_page=100', { own: true, timeout: 60_000 })).body;
    for (const m of Array.isArray(rows) ? rows : []) if (m?.role === 'admin' && m.organization?.login) slugs.push(...await listPublic(m.organization.login, kernel));
  } catch { whole = false; }
  return { slugs, whole };
}

// Reads every public repository of listOwned (never those of the other owners of the configured hubs) once and raises or clears its alarm. The slugs come from
// GitHub, not from the settings: a repository the engine does not list gets a reader from make(slug), a listed one keeps its hub.
// A list that fails leaves every alarm as it was (the result's `unread` names each failed read); a facts read that fails leaves that repository's alarm as it was. An alarm
// of a repository that is no longer in the list (private, archived, gone) is cleared.
// `guard(slug, settings, call)` (bin/of.mjs: src/refused-call.mjs guarded) makes a refused facts read once; it returns the call's value, or a marker that skips the repository.
const withUnread = (list, unread) => Object.defineProperty(list, 'unread', { value: unread }); // not enumerable: the list still compares as the slugs
export async function watchClonometer(db, hubs, { kernel, make, guard = (_s, _x, call) => call() } = {}) {
  const known = new Map((hubs ?? []).filter(h => h?.slug).map(h => [String(h.slug).toLowerCase(), h]));
  let slugs, whole;
  try {
    const list = await listOwned(kernel);
    if (!list) return withUnread([], ['no signed-in GitHub user was read']); // a read that gave no user is no pass: read again soon
    ({ slugs, whole } = list);
  } catch (e) { return withUnread([], [e?.message ?? 'the list']); }
  const raised = [], unread = [], seen = new Set();
  for (const slug of slugs) {
    if (seen.has(slug.toLowerCase())) continue;
    seen.add(slug.toLowerCase());
    const hub = known.get(slug.toLowerCase()) ?? make?.(slug);
    if (!hub?.counterFacts) continue;
    let facts;
    // A repository whose facts read is refused is read once, then skipped while the settings and the engine start stay the same.
    try { facts = await guard(slug, [...known.keys()], () => hub.counterFacts()); } catch (e) { unread.push(`${slug}: ${e?.message ?? e}`); continue; }
    if (typeof facts === 'symbol') continue; // refused before: not read this pass
    const why = judge(facts);
    // A failed counter in a repository with no token secret is the owner's to fix (a token only he can make): no engine ticket can clear it.
    if (why) { db.alarm({ key: alarmKey(slug), text: `${slug}: ${why}`, ...(facts.tokenMissing && { class: 'owner' }) }); raised.push(slug); }
    else db.clearAlarm(alarmKey(slug));
  }
  if (whole) for (const a of db.alarms()) if (a.key.startsWith('clonometer:') && !seen.has(a.key.slice(11))) db.clearAlarm(a.key);
  // `unread`: the reads that failed (a GitHub rate limit, a network fault). Their alarms stand as they were; the caller reads again soon, not an hour later.
  return withUnread(raised, unread);
}
