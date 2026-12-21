// Read-only: link pass counts by work stream (lane) from the live engine's per-outcome line-links records.
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
const db = new DatabaseSync(`${homedir()}/.outcome-factory/board/state/work.db`, { readOnly: true });
const lane = new Map(db.prepare('SELECT id, lane FROM tickets').all().map(r => [r.id, r.lane || '(none)']));
const by = new Map();
for (const r of db.prepare("SELECT name, value FROM intake WHERE name LIKE 'line-links:%'").all()) {
  const id = r.name.slice(11); let o; try { o = JSON.parse(r.value); } catch { continue; }
  const k = lane.get(id) ?? '(none)'; const s = by.get(k) ?? { outcomes: 0, linked: 0, after: 0, dropped: 0, blockers: 0, failed: 0 };
  s.outcomes++; if (o.failed) s.failed++; else { const a = o.after.added.length, b = o.blockers.added.length; s.after += a; s.dropped += o.after.dropped.length; s.blockers += b; if (a || b) s.linked++; }
  by.set(k, s);
}
const rows = [...by].sort((x, y) => y[1].after - x[1].after);
console.log('| Work stream | Outcomes passed | Outcomes linked | After rows added | After rows dropped | Blockers added |\n|---|---|---|---|---|---|');
for (const [k, s] of rows) console.log(`| ${k} | ${s.outcomes} | ${s.linked} | ${s.after} | ${s.dropped} | ${s.blockers} |`);
const t = rows.reduce((a, [, s]) => { for (const k in s) a[k] = (a[k] ?? 0) + s[k]; return a; }, {});
console.log(`| **All** | ${t.outcomes} | ${t.linked} | ${t.after} | ${t.dropped} | ${t.blockers} |`);
