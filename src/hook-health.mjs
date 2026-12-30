// What GitHub's webhooks tell the engine, and whether they can be trusted. A signed message about a repository makes it live: its main
// is then read when a message says it moved, and the timed reads become a slow backup (src/controller.mjs mainLooks;
// src/github-poll.mjs). A backup read that finds a change no message told of puts the repository back to full-speed reads, with an
// alarm, until the next message comes. A repository that never sent a message is read at full speed.
export const HEARD_KEY = 'hook:heard:', ALARM_KEY = 'hook-lost:';
// A change found with no message is given this long for its message to come.
export const LATE_MS = 60_000;
// An event the poll found with a key is judged only this long after it happened: GitHub delivers a message late at times, and a message
// that comes in the grace settles it. Judged at once, a slow message raised the alarm and its own arrival cleared it a moment later.
export const GRACE_MS = 10 * 60_000;
const KEEP_MS = 60_000, KEYS_MS = 24 * 3_600_000, KEYS_MAX = 2000; // the events messages told of are remembered this long, at most this many // the time of the last message is stored at most this often

// doorShut: the engine's door for the messages is not listening yet. GitHub does not send a message again that nobody took, so an event
// that ends before the door listens (opened) can never bring one, and the poll finding it is no lost message.
export function hookHealth(db, { now = () => db.now(), log = () => {}, doorShut = false } = {}) {
  let from = doorShut ? Infinity : now();
  const repos = new Map();
  const slug = r => String(r ?? '').toLowerCase();
  // last: the newest message; since: live from then on; lost: no trust until a message comes.
  function of(repo) {
    const key = slug(repo);
    let r = repos.get(key);
    if (!r) {
      const kept = Number(db.kv(HEARD_KEY + key) ?? NaN), lost = db.alarmed(ALARM_KEY + key).count > 0;
      repos.set(key, r = { last: Number.isFinite(kept) ? kept : null, saved: Number.isFinite(kept) ? kept : -Infinity, since: from, lost, main: false, keys: new Map(), pending: new Map() });
    }
    return r;
  }
  function lose(repo, r, what) {
    r.lost = true;
    log(`GitHub messages of ${repo} are missing: ${what}`);
    db.alarm({ key: `hook-lost:${slug(repo)}`, text: `GitHub sent no message about ${what} in ${repo}: the engine reads this repository at full speed again until a message comes` });
  }
  // Events found with no message yet, judged once their grace has passed: a message that came in the meantime has put its key in `keys`.
  function settle(repo, r) {
    for (const [k, p] of r.pending) {
      if (r.keys.has(k) || r.lost) r.pending.delete(k);
      else if (now() - p.at >= GRACE_MS) { r.pending.delete(k); if (r.last !== null && p.at >= r.since) lose(repo, r, p.what); }
    }
  }
  return {
    // The door listens from now on: only events from here on are judged by their messages.
    opened(at = now()) { from = at; for (const r of repos.values()) r.since = Math.max(r.since, at); },
    // A signed message. told: { repo, main } (adapters/github.mjs hookTold). Wakes the engine for one about main.
    heard(told) {
      if (!told?.repo) return;
      const r = of(told.repo), key = slug(told.repo), at = now();
      if (r.last === null || r.lost) r.since = at;
      if (r.lost) { r.lost = false; db.clearAlarm(ALARM_KEY + key); }
      r.last = at;
      if (told.key) { r.keys.set(String(told.key).toLowerCase(), at); r.pending.delete(String(told.key).toLowerCase()); if (r.keys.size > KEYS_MAX) for (const [k, t] of r.keys) if (at - t > KEYS_MS || r.keys.size > KEYS_MAX) r.keys.delete(k); }
      if (at - r.saved >= KEEP_MS) { r.saved = at; db.kv(HEARD_KEY + key, String(at)); }
      if (!told.main || r.main) return;
      r.main = true;
      db.wakeSoon?.();
    },
    live(repo) {
      const r = of(repo);
      settle(repo, r);
      return r.last !== null && !r.lost;
    },
    // Whether a message said main moved since the last look; the look takes it, and one that failed gives it back.
    toldMain: repo => of(repo).main,
    takeMain(repo) { of(repo).main = false; },
    giveBackMain(repo) { of(repo).main = true; },
    // The poll added an event that happened at `at` and no message had brought.
    // key: the poll's event. A message that told of that very event came, so nothing was lost, even if the door kept nothing of it.
    missed(repo, what, at, key) {
      const r = of(repo);
      settle(repo, r);
      const k = key ? String(key).toLowerCase() : null;
      if (k && r.keys.has(k)) return;
      if (r.last === null || r.lost || at < r.since || now() - at < LATE_MS) return;
      if (k) { r.pending.set(k, { at, what }); settle(repo, r); return; }
      lose(repo, r, what);
    },
  };
}
