#!/usr/bin/env node
// ONE-OFF data repair, not an engine capability (owner, 2026-12-09): take the audits under a full-audit conductor back for their pick,
// and make the conductor wait for that full audit. It uses only generic routes: GET /api/tickets (to list the audits),
// POST /api/tickets/:id/picks (take one back; a repeat changes nothing) and PUT /api/tickets/:id/blockers (the conductor waits).
// Usage: node scripts/one-off/reset-audit-conductor.mjs [--api http://127.0.0.1:7436] [--token <token>] [--dry-run] [--no-block] <conductor id> <full-audit conductor id>
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args.splice(i, 2)[1]; };
const dry = args.includes('--dry-run') && args.splice(args.indexOf('--dry-run'), 1);
const noBlock = args.includes('--no-block') && args.splice(args.indexOf('--no-block'), 1); // the full audit is already a child of the conductor in the tracker: it needs no block
const api = flag('--api', 'http://127.0.0.1:7436');
const token = flag('--token', null) ?? (() => { try { return JSON.parse(readFileSync(join(homedir(), '.outcome-factory', 'engine.json'), 'utf8')).token; } catch { return null; } })();
const [conductor, full] = args;
if (!conductor || !full || !token) { console.error('give the conductor id, the full-audit conductor id and a token (or have ~/.outcome-factory/engine.json)'); process.exit(2); }
const call = async (method, path, body) => {
  const res = await fetch(`${api}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { ok: res.ok, status: res.status, out: await res.json().catch(() => ({})) };
};

const tickets = [];
for (let offset = 0; ; offset += 1000) {
  const r = await call('GET', `/api/tickets?limit=1000&offset=${offset}`);
  if (!r.ok) { console.log(`HTTP ${r.status} ${r.out.error ?? ''}`); process.exit(1); }
  tickets.push(...r.out);
  if (r.out.length < 1000) break;
}
const parents = new Set(tickets.map(t => t.parent).filter(Boolean));
const head = tickets.find(t => t.id === conductor);
if (!head) { console.log(`no ticket ${conductor}`); process.exit(1); }
// The audits: the work tickets directly under the full-audit conductor (a nested outcome is a conductor, never an audit).
// A cancelled ticket or one with no job (a close gate, a ticket someone cancelled) is not an audit.
const audits = tickets.filter(t => t.parent === full && !parents.has(t.id) && t.job && t.intent !== 'cancelled');
let bad = 0;
for (const t of audits) {
  if (dry) { console.log(`${t.id}: would take back`); continue; }
  const r = await call('POST', `/api/tickets/${encodeURIComponent(t.id)}/picks`, {});
  if (!r.ok) { bad++; console.log(`${t.id}: HTTP ${r.status} ${r.out.error ?? ''}`); continue; }
  console.log(`${t.id}: ${r.out.added ? `question round ${r.out.round}, ${r.out.findings} findings` : `left alone (${r.out.reason})`}`);
}
if (!noBlock && full !== head.parent && !(head.blockers ?? []).includes(full)) {
  if (dry) console.log(`${conductor}: would wait for ${full}`);
  else {
    const r = await call('PUT', `/api/tickets/${encodeURIComponent(conductor)}/blockers`, { add: [full] });
    if (!r.ok) { bad++; console.log(`${conductor}: blocker HTTP ${r.status} ${r.out.error ?? ''}`); } else console.log(`${conductor}: waits for ${full}`);
  }
}
process.exit(bad ? 1 : 0);
