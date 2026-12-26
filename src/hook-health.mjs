// What GitHub's webhooks tell the engine, and whether they can be trusted. A signed message about a repository makes it live: its pull
// requests and its main are then read when a message says they changed, and the timed reads become a slow backup (src/controller.mjs,
// the merge look; src/github-poll.mjs). A backup read that finds a change no message told of puts the repository back to full-speed
// reads, with an alarm, until the next message comes. A repository that never sent a message is read at full speed.
export const HEARD_KEY = 'hook:heard:', JOBS_KEY = 'hook:jobs:', ALARM_KEY = 'hook-lost:';
// A change found with no message is given this long for its message to come.
export const LATE_MS = 60_000;
const KEEP_MS = 60_000; // the time of the last message is stored at most this often

export function hookHealth(db, { now = () => db.now(), log = () => {} } = {}) {
  const started = now(), repos = new Map();
  const slug = r => String(r ?? '').toLowerCase();
  // last: the newest message; since: live from then on; lost: no trust until a message comes; suspect: a change found with no message yet.
  function of(repo) {
    const key = slug(repo);
    let r = repos.get(key);
    if (!r) {
      const kept = Number(db.kv(HEARD_KEY + key) ?? NaN), lost = db.alarmed(ALARM_KEY + key).count > 0;
      repos.set(key, r = { last: Number.isFinite(kept) ? kept : null, saved: Number.isFinite(kept) ? kept : -Infinity, since: started, lost, suspect: null, look: false, main: false, others: new Set(), runs: new Set(), wants: new Set(), ci: new Map(), named: new Set(), jobs: db.kv(JOBS_KEY + key) != null });
    }
    return r;
  }
  function lose(repo, r, what) {
    Object.assign(r, { lost: true, suspect: null });
    log(`GitHub messages of ${repo} are missing: ${what}`);
    db.alarm({ key: `hook-lost:${slug(repo)}`, text: `GitHub sent no message about ${what} in ${repo}: the engine reads this repository at full speed again until a message comes` });
  }
  return {
    // A signed message. told: { repo, prs, main, others, look, ci } (adapters/github.mjs githubHook heard). Wakes the engine only for
    // a pull request that waits, or for main while one waits.
    heard(told) {
      if (!told?.repo) return;
      const r = of(told.repo), key = slug(told.repo), at = now();
      if (r.last === null || r.lost) r.since = at;
      if (r.lost) { r.lost = false; db.clearAlarm(ALARM_KEY + key); }
      r.last = at; r.suspect = null;
      if (at - r.saved >= KEEP_MS) { r.saved = at; db.kv(HEARD_KEY + key, String(at)); }
      if (told.ci) {
        const { key: id, done, labels } = told.ci;
        if (labels && !r.jobs) { r.jobs = true; db.kv(JOBS_KEY + key, String(at)); }
        r.named.add(id);
        if (r.named.size > 1000) r.named.delete(r.named.values().next().value); // the newest are enough
        if (done) r.ci.delete(id);
        else if (!r.ci.has(id)) r.ci.set(id, { at: told.ci.at ?? at, labels });
      }
      if (!told.look || !r.wants.size) return;
      const mine = (told.prs ?? []).filter(n => r.wants.has(n));
      if (!told.main && told.prs?.length && !mine.length) return; // it names pull requests, and none of them waits
      const was = r.look;
      r.look = true;
      if (told.main) r.main = true;
      // A message about main names no pull request because it means none.
      if (told.others || mine.length || !told.main) for (const n of mine.length ? mine : r.wants) (told.others ? r.others : r.runs).add(n);
      if (!was) db.wakeSoon?.();
    },
    // The CI jobs and runs that may wait for a runner, as `job:<id>` or `run:<id>` -> { at, labels } (src/runner-fallback.mjs).
    ci: repo => of(repo).ci,
    // Whether a message of this process named one of these jobs or runs.
    named: (repo, ...ids) => ids.some(id => of(repo).named.has(id)),
    // A job message has come from the repository: its webhook sends them.
    tellsJobs: repo => of(repo).jobs,
    // The pull requests of the repository that wait for a merge now.
    wants(repo, numbers) { of(repo).wants = new Set(numbers); },
    live(repo) {
      const r = of(repo);
      if (r.suspect && now() - r.suspect.at >= LATE_MS) lose(repo, r, r.suspect.what);
      return r.last !== null && !r.lost;
    },
    told: repo => of(repo).look,
    toldMain: repo => of(repo).main,
    // The look takes what was told; one that failed gives it back.
    take(repo) { const r = of(repo), out = [...r.others]; r.look = false; r.others.clear(); return out; },
    // The pull requests a message about a run may mean: their runs are read again even when all had ended.
    takeRuns(repo) { const r = of(repo), out = [...r.runs]; r.runs.clear(); return out; },
    takeMain(repo) { of(repo).main = false; },
    giveBackMain(repo) { of(repo).main = true; },
    giveBack(repo, others = [], runs = []) { const r = of(repo); r.look = true; for (const n of others) r.others.add(n); for (const n of runs) r.runs.add(n); },
    // A backup read found a change. since: the time from which a message would have told of it.
    suspect(repo, what, since) {
      const r = of(repo);
      if (r.last === null || r.lost || r.suspect || since < r.since || r.last >= since) return;
      r.suspect = { at: now(), what };
    },
    // The poll added an event that happened at `at` and no message had brought.
    missed(repo, what, at) {
      const r = of(repo);
      if (r.last === null || r.lost || at < r.since || now() - at < LATE_MS) return;
      lose(repo, r, what);
    },
  };
}
