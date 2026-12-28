// After the owner answers a question about a page's look (setting `cards.reviews`), each of its page changes is followed to the
// live page: shipped or kept (the answer's `kept` names), then its pull request merged, then its release live. Then the live page is
// pictured at the pair's address and size and judged by judgeLive (src/live-compare.mjs). The result of each change is stored on the
// question as `live: { <name>: { state, why, before, after, fix } }`. A change that differs files one fix ticket; a page that cannot
// be read stores `not-compared` with its reason, never `matches`. A change whose release is not live has no result yet.
import { judgeLive } from './live-compare.mjs';
import { pairsOf, keptChanges } from './page-changes.mjs';

export const PREFIX = 'livefollow:';
const read = (db, key) => { try { return JSON.parse(db.kv(key) ?? 'null'); } catch { return null; } };

// The record of an answered question: its changes, each shipped or kept. Nothing is kept for a question with no changes.
export function startFollow(db, ticket, round, changes, kept = []) {
  const list = (changes ?? []).filter(c => c && typeof c === 'object' && c.name);
  if (!list.length) return false;
  const held = new Set(Array.isArray(kept) ? kept : []);
  const key = `${PREFIX}${ticket}:${round}`;
  if (db.kv(key) != null) return false;
  db.kv(key, JSON.stringify({ ticket, round, changes: keptChanges(list, ref => ref).map((c, i) => ({ ...c, ...(list[i].release ? { release: list[i].release } : {}), ...(Array.isArray(list[i].ignore) ? { ignore: list[i].ignore } : {}) })),
    kinds: Object.fromEntries(list.map(c => [c.name, held.has(c.name) ? 'kept' : 'shipped'])), live: {}, filed: {} }));
  return true;
}

// One pass over the followed questions. `on()`: setting cards.reviews. Injected: merged(rec, change) and released(rec, change) give
// true once the pull request is merged and the release is live; shoot(change, pair) gives { bytes, ref } or { error };
// bytesOf(ref) gives an approved picture; file(rec, change, why) files a fix ticket and gives its id.
export async function followLive(db, { on, merged, released, shoot, bytesOf, file }) {
  if (!on()) return [];
  const done = [];
  for (const key of db.kvKeys(PREFIX)) {
    const rec = read(db, key);
    if (!rec) continue;
    const due = rec.changes.filter(c => !rec.live[c.name]);
    if (!due.length) continue;
    const ready = [];
    for (const c of due) if (await merged(rec, c) && await released(rec, c)) ready.push(c);
    if (!ready.length) continue;
    const shots = new Map();
    for (const c of ready) for (const p of pairsOf(c)) shots.set(p, await shoot(c, p).catch(e => ({ error: String(e?.message ?? e).slice(0, 200) })));
    const save = () => db.kv(key, JSON.stringify(rec));
    const results = judgeLive({ changes: ready, kinds: rec.kinds, bytesOf, liveOf: (c, p) => shots.get(p),
      file: () => null });
    // The fix tickets are filed here, once for each change, and kept in the record before the result is stored.
    for (const c of ready) {
      const r = results[c.name];
      if (r?.state === 'differs') { rec.filed[c.name] ??= await file(rec, c, r.why); r.fix = rec.filed[c.name]; save(); }
      if (r) rec.live[c.name] = r;
    }
    save();
    const view = db.questionView?.(rec.ticket, rec.round) ?? {};
    db.setQuestionView(rec.ticket, rec.round, { ...view, live: rec.live });
    done.push(...ready.map(c => ({ ticket: rec.ticket, round: rec.round, name: c.name, state: rec.live[c.name]?.state })));
  }
  return done;
}
