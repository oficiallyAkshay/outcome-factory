// Read-only look at the live engine's line-links keys. Usage: node .proof/kv.mjs [report]
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
const db = new DatabaseSync(`${homedir()}/.outcome-factory/board/state/work.db`, { readOnly: true });
const tables = db.prepare("select name from sqlite_master where type='table'").all().map(r => r.name);
const k = 'intake';
const cols = db.prepare(`pragma table_info(${k})`).all().map(c => c.name);
const [kc, vc] = cols;
const rows = db.prepare(`select ${kc} k, ${vc} v from ${k} where ${kc} like 'line-links%'`).all();
if (process.argv[2] === 'report') { console.log(rows.find(r => r.k === 'line-links')?.v ?? 'no report yet'); process.exit(0); }
if (process.argv[2] === 'json') { console.log(JSON.stringify(rows.filter(r => r.k !== 'line-links').map(r => { try { return JSON.parse(r.v); } catch { return { id: r.k, tries: r.v }; } }))); process.exit(0); }
console.log(`table ${k} (${cols.join(',')}); ${rows.length} line-links keys; report ${rows.some(r => r.k === 'line-links') ? 'written' : 'not yet'}`);
for (const r of rows) if (r.k !== 'line-links') { let s = r.v; try { const o = JSON.parse(r.v); s = o.failed ? `FAILED ${o.failed}` : `after+${o.after.added.length} drop${o.after.dropped.length} blk+${o.blockers.added.length}`; } catch {} console.log(r.k, s); }
