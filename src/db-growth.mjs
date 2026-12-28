// A read-only report of the work database: each table's bytes, its rows per day over the last days, the bytes per day that
// makes, and how many rows are older than a keep time. It reads, never deletes: what to keep shorter is the owner's call.
import { DatabaseSync } from 'node:sqlite';
import { DAY } from './time.mjs';

const TIME = ['at', 'created', 'sent', 'asked', 'started', 'ts', 'time'];
const q = n => `"${n.replaceAll('"', '""')}"`;

export function tableGrowth(path, { now = Date.now, days = 7, keep = 30 } = {}) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const bytes = new Map(db.prepare('SELECT name, sum(pgsize) b FROM dbstat GROUP BY name').all().map(r => [r.name, Number(r.b)]));
    const out = [];
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
      const cols = db.prepare(`PRAGMA table_info(${q(name)})`).all().map(c => c.name);
      // The size of a table is its own pages and the pages of its indexes.
      const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name=?").all(name).reduce((s, i) => s + (bytes.get(i.name) ?? 0), 0);
      const size = (bytes.get(name) ?? 0) + idx, rows = Number(db.prepare(`SELECT count(*) n FROM ${q(name)}`).get().n);
      const t = TIME.find(c => cols.includes(c)), row = { table: name, rows, bytes: size, perDayRows: null, perDayBytes: null, olderThanKeep: null, timeColumn: t ?? null };
      if (t && rows) {
        // A time held in seconds or in text is not milliseconds: such a table gets no rate rather than a wrong one.
        const kind = db.prepare(`SELECT typeof(max(${q(t)})) k, max(${q(t)}) m FROM ${q(name)}`).get();
        if (kind.k === 'integer' && kind.m > 1e11) {
          const since = now() - days * DAY, recent = Number(db.prepare(`SELECT count(*) n FROM ${q(name)} WHERE ${q(t)} >= ?`).get(since).n);
          row.perDayRows = recent / days;
          row.perDayBytes = Math.round(size / rows * row.perDayRows);
          row.olderThanKeep = Number(db.prepare(`SELECT count(*) n FROM ${q(name)} WHERE ${q(t)} < ?`).get(now() - keep * DAY).n);
        }
      }
      out.push(row);
    }
    return out.sort((a, b) => b.bytes - a.bytes);
  } finally { db.close(); }
}

const mb = n => n == null ? '-' : n >= 1e5 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e3).toFixed(1)} KB`;
export function growthText(rows, { top = 15, days = 7, keep = 30 } = {}) {
  const head = `table, size, rows, rows a day and size a day (last ${days} days), rows older than ${keep} days`;
  return [head, ...rows.slice(0, top).map(r => `${r.table} ${mb(r.bytes)}, ${r.rows} rows, ${r.perDayRows == null ? 'no time column' : `${Math.round(r.perDayRows)} a day, ${mb(r.perDayBytes)} a day, ${r.olderThanKeep} older`}`)].join('\n');
}
