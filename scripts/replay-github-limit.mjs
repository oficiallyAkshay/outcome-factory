// Replays real days of new pull requests through the engine's own limiter and prints the waits.
//   node scripts/replay-github-limit.mjs <arrivals.json> [--gap s] [--carry n] [--min s]...
// arrivals.json: [{ "t": ms the run asked, "rank": "urgent"|"normal"|"bulk" }, ...]. Each run asks, comes back at the time it was
// given and goes; the replay never refuses (it cannot know GitHub's answer), so it reports the most turns in any hour and any two
// hours as well: GitHub refused after 44 in an hour and 105 in two (2026-12-23).
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { open } from '../src/db.mjs';
import { hold, SERVICES } from '../src/limiter.mjs';

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.ceil(s.length * p) - 1] : 0; };

export function replay(arrivals, { gap, carry, min, rankOf = a => a.rank ?? 'normal' } = {}) {
  let now = 0;
  const db = open(':memory:', { now: () => now });
  const was = SERVICES.github.slow['pr.new'], g = gap ?? was.gap;
  const row = { ...SERVICES.github, slow: { 'pr.new': { ...was, gap: g, carry: carry === undefined ? was.carry : carry * g, min: min ?? was.min } } };
  const rows = { github: row }, queue = arrivals.map((a, i) => ({ at: a.t, id: `r${i}`, a, asked: a.t })).sort((x, y) => x.at - y.at);
  const out = [];
  while (queue.length) {
    queue.sort((x, y) => x.at - y.at);
    const q = queue.shift(); now = Math.max(now, q.at);
    const h = hold(db, 'github', 'pr.new', q.id, { rows, rank: rankOf(q.a) });
    if (!h) out.push({ ...q.a, id: q.id, asked: q.asked, went: now }); else { q.at = h.at; queue.push(q); }
  }
  const waits = out.map(x => (x.went - x.asked) / 60_000);
  const times = out.map(x => x.went).sort((a, b) => a - b);
  const most = span => { let m = 0; for (let i = 0, j = 0; i < times.length; i++) { while (times[i] - times[j] >= span) j++; m = Math.max(m, i - j + 1); } return m; };
  return { n: out.length, p90: pct(waits, .9), p50: pct(waits, .5), max: Math.max(0, ...waits), hour: most(3_600_000), twoHours: most(7_200_000), out };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, ...rest] = process.argv.slice(2), flag = n => { const i = rest.indexOf(`--${n}`); return i < 0 ? undefined : Number(rest[i + 1]); };
  const arrivals = JSON.parse(readFileSync(file, 'utf8'));
  const { out, ...r } = replay(arrivals, { gap: flag('gap') && flag('gap') * 1000, carry: flag('carry'), min: flag('min') === undefined ? undefined : flag('min') * 1000 });
  console.log(JSON.stringify(r));
}
