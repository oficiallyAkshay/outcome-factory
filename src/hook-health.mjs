// What GitHub's webhooks tell the engine, and whether they can be trusted. A signed message about a repository makes it live: its main
// is then read when a message says it moved, and the timed reads become a slow backup (src/controller.mjs mainLooks;
// src/github-poll.mjs). A backup read that finds a change no message told of puts the repository back to full-speed reads, with an
// alarm, until the next message comes. A repository that never sent a message is read at full speed.
export const HEARD_KEY = 'hook:heard:', JOBS_KEY = 'hook:jobs:', ALARM_KEY = 'hook-lost:';
// A change found with no message is given this long for its message to come.
export const LATE_MS = 60_000;
const KEEP_MS = 60_000; // the time of the last message is stored at most this often

export function hookHealth(db, { now = () => db.now(), log = () => {} } = {}) {
  const started = now(), repos = new Map();
  const slug = r => String(r ?? '').toLowerCase();
  // last: the newest message; since: live from then on; lost: no trust until a message comes.
  function of(repo) {
    const key = slug(repo);
    let r = repos.get(key);
    if (!r) {
      const kept = Number(db.kv(HEARD_KEY + key) ?? NaN), lost = db.alarmed(ALARM_KEY + key).count > 0;
      repos.set(key, r = { last: Number.isFinite(kept) ? kept : null, saved: Number.isFinite(kept) ? kept : -Infinity, since: started, lost, main: false, ci: new Map(), named: new Set(), jobs: db.kv(JOBS_KEY + key) != null });
    }
    return r;
  }
  function lose(repo, r, what) {
    r.lost = true;
    log(`GitHub messages of ${repo} are missing: ${what}`);
    db.alarm({ key: `hook-lost:${slug(repo)}`, text: `GitHub sent no message about ${what} in ${repo}: the engine reads this repository at full speed again until a message comes` });
  }
  return {
    // A signed message. told: { repo, main, ci } (adapters/github.mjs hookTold). Wakes the engine for one about main.
    heard(told) {
      if (!told?.repo) return;
      const r = of(told.repo), key = slug(told.repo), at = now();
      if (r.last === null || r.lost) r.since = at;
      if (r.lost) { r.lost = false; db.clearAlarm(ALARM_KEY + key); }
      r.last = at;
      if (at - r.saved >= KEEP_MS) { r.saved = at; db.kv(HEARD_KEY + key, String(at)); }
      if (told.ci) {
        const { key: id, done, labels } = told.ci;
        if (labels && !r.jobs) { r.jobs = true; db.kv(JOBS_KEY + key, String(at)); }
        r.named.add(id);
        if (r.named.size > 1000) r.named.delete(r.named.values().next().value); // the newest are enough
        if (done) r.ci.delete(id);
        else if (!r.ci.has(id)) r.ci.set(id, { at: told.ci.at ?? at, labels });
      }
      if (!told.main || r.main) return;
      r.main = true;
      db.wakeSoon?.();
    },
    // The CI jobs and runs that may wait for a runner, as `job:<id>` or `run:<id>` -> { at, labels } (src/runner-fallback.mjs).
    ci: repo => of(repo).ci,
    // Whether a message of this process named one of these jobs or runs.
    named: (repo, ...ids) => ids.some(id => of(repo).named.has(id)),
    // A job message has come from the repository: its webhook sends them.
    tellsJobs: repo => of(repo).jobs,
    live(repo) {
      const r = of(repo);
      return r.last !== null && !r.lost;
    },
    // Whether a message said main moved since the last look; the look takes it, and one that failed gives it back.
    toldMain: repo => of(repo).main,
    takeMain(repo) { of(repo).main = false; },
    giveBackMain(repo) { of(repo).main = true; },
    // The poll added an event that happened at `at` and no message had brought.
    missed(repo, what, at) {
      const r = of(repo);
      if (r.last === null || r.lost || at < r.since || now() - at < LATE_MS) return;
      lose(repo, r, what);
    },
  };
}
