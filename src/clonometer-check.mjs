// A public repository of the engine's list must count its clones and show the count: one alarm line per repository, keyed
// clonometer:<owner/name>, up while the counter or its badge is missing or the counter's last finished run failed. The next read
// that finds the counter, the badge and a good run clears it. Forks, archived and private repositories are not asked.
// The repositories come from GitHub's list of the signed-in user's public ones, read through the GitHub kernel the caller hands in.
// This file stays a leaf (adapters/github.mjs imports it), so it imports no kernel. The facts come from the hub (adapters/github.mjs counterFacts); this file only judges them.

export const CLONOMETER_ACTION = 'oficiallyAkshay/clonometer';
export const BADGE_FILE = 'badges/clones.json';
export const alarmKey = slug => `clonometer:${String(slug).toLowerCase()}`;

// facts: { visibility, fork, archived, workflows: [{ path, conclusion }], readme } -> the one sentence of the fault, or null.
// A workflow in facts runs the counter action; conclusion is the last finished run's result, null when none finished.
export function judge(f) {
  if (!f || f.visibility !== 'public' || f.fork || f.archived) return null;
  const flows = f.workflows ?? [];
  const faults = [];
  if (!flows.length) faults.push('no workflow runs the counter on the default branch');
  else if (!flows.some(w => w.conclusion)) faults.push('the counter has no finished run');
  else if (flows.every(w => !w.conclusion || w.conclusion === 'failure')) faults.push('the last finished run of the counter failed');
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

// Reads every public repository of the signed-in GitHub user (the owner's own account, never the owners of the configured hubs) once and raises or clears its alarm. The slugs come from
// GitHub, not from the settings: a repository the engine does not list gets a reader from make(slug), a listed one keeps its hub.
// A list that fails leaves every alarm as it was; a facts read that fails leaves that repository's alarm as it was. An alarm
// of a repository that is no longer in the list (private, archived, gone) is cleared.
// `guard(slug, settings, call)` (bin/of.mjs: src/refused-call.mjs guarded) makes a refused facts read once; it returns the call's value, or a marker that skips the repository.
export async function watchClonometer(db, hubs, { kernel, make, guard = (_s, _x, call) => call() } = {}) {
  const known = new Map((hubs ?? []).filter(h => h?.slug).map(h => [String(h.slug).toLowerCase(), h]));
  let slugs;
  try {
    const owner = String((await kernel.get('user', { timeout: 60_000 })).body?.login ?? '').trim();
    if (!owner) return [];
    slugs = await listPublic(owner, kernel);
  } catch { return []; }
  const raised = [], seen = new Set();
  for (const slug of slugs) {
    if (seen.has(slug.toLowerCase())) continue;
    seen.add(slug.toLowerCase());
    const hub = known.get(slug.toLowerCase()) ?? make?.(slug);
    if (!hub?.counterFacts) continue;
    let facts;
    // A repository whose facts read is refused is read once, then skipped while the settings and the engine start stay the same.
    try { facts = await guard(slug, [...known.keys()], () => hub.counterFacts()); } catch { continue; }
    if (typeof facts === 'symbol') continue; // refused before: not read this pass
    const why = judge(facts);
    if (why) { db.alarm({ key: alarmKey(slug), text: `${slug}: ${why}` }); raised.push(slug); }
    else db.clearAlarm(alarmKey(slug));
  }
  for (const a of db.alarms()) if (a.key.startsWith('clonometer:') && !seen.has(a.key.slice(11))) db.clearAlarm(a.key);
  return raised;
}
