#!/usr/bin/env node
// ONE-OFF repair of bad data, not an engine feature. It calls only generic engine routes: GET /api/tickets (to find the audits
// under a full-audit conductor) and POST /api/tickets/:id/picks (the take-back for picks) for each. The engine writes every row;
// a repeat changes nothing. Setting a block or a line on the conductor is left to PUT /api/tickets/:id/blockers and /line.
// Usage: node scripts/one-off/reset-audit-conductor.mjs [--api http://127.0.0.1:7436] [--token <token>] <full-audit conductor id>
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args.splice(i, 2)[1]; };
const api = flag('--api', 'http://127.0.0.1:7436');
const token = flag('--token', null) ?? (() => { try { return JSON.parse(readFileSync(join(homedir(), '.outcome-factory', 'engine.json'), 'utf8')).token; } catch { return null; } })();
const [full] = args;
if (!full || !token) { console.error('give the full-audit conductor id and a token (or have ~/.outcome-factory/engine.json)'); process.exit(2); }
const call = async (path, init = {}) => {
  const res = await fetch(`${api}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  return { res, out: await res.json().catch(() => ({})) };
};
const all = [];
for (let offset = 0; ; offset += 100) {
  const { res, out } = await call(`/api/tickets?limit=100&offset=${offset}`);
  if (!res.ok) { console.log(`HTTP ${res.status}`); process.exit(1); }
  const rows = Array.isArray(out) ? out : out.tickets ?? [];
  all.push(...rows);
  if (rows.length < 100) break;
}
const parents = new Set(all.map(t => t.parent).filter(Boolean));
let bad = 0;
for (const t of all.filter(t => t.parent === full && !parents.has(t.id))) {
  const { res, out } = await call(`/api/tickets/${encodeURIComponent(t.id)}/picks`, { method: 'POST', body: '{}' });
  if (!res.ok) { bad++; console.log(`${t.id}: HTTP ${res.status} ${out.error ?? ''}`); continue; }
  console.log(`${t.id}: ${out.added ? `question round ${out.round}, ${out.findings} findings` : `left alone (${out.reason})`}`);
}
process.exit(bad ? 1 : 0);
