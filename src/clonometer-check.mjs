// A public repository of the engine's list must count its clones and show the count: one alarm line per repository, keyed
// clonometer:<owner/name>, up while the counter or its badge is missing or the counter's last finished run failed. The next read
// that finds the counter, the badge and a good run clears it. Forks, archived and private repositories are not asked.
// The facts come from the hub (adapters/github.mjs counterFacts); this file only judges them.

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

// Reads each hub once and raises or clears its alarm. A read that fails leaves the repository's alarm as it was.
export async function watchClonometer(db, hubs) {
  const raised = [];
  for (const hub of hubs ?? []) {
    if (!hub?.slug || !hub.counterFacts) continue;
    let facts;
    try { facts = await hub.counterFacts(); } catch { continue; }
    const why = judge(facts);
    if (why) { db.alarm({ key: alarmKey(hub.slug), text: `${hub.slug}: ${why}` }); raised.push(String(hub.slug)); }
    else db.clearAlarm(alarmKey(hub.slug));
  }
  return raised;
}
