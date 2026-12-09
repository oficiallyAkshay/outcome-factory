#!/usr/bin/env node
// Take back finished audit tickets whose findings never went to the owner: each opens its pick question and waits.
// It calls the engine's own route (POST /api/tickets/:id/picks), so the engine writes every row; a repeat changes nothing.
// Usage: node scripts/repair-audit-picks.mjs [--api http://127.0.0.1:7436] [--token <token>] [--dry-run] <ticket id>...
// The token defaults to the one in ~/.outcome-factory/engine.json. With --dry-run it only lists the tickets it would take back.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args.splice(i, 2)[1]; };
const dry = args.includes('--dry-run') && args.splice(args.indexOf('--dry-run'), 1);
const api = flag('--api', 'http://127.0.0.1:7436');
const token = flag('--token', null) ?? (() => { try { return JSON.parse(readFileSync(join(homedir(), '.outcome-factory', 'engine.json'), 'utf8')).token; } catch { return null; } })();
if (!args.length || !token) { console.error('give ticket ids and a token (or have ~/.outcome-factory/engine.json)'); process.exit(2); }

let bad = 0;
for (const id of args) {
  if (dry) { console.log(`${id}: would take back`); continue; }
  const res = await fetch(`${api}/api/tickets/${encodeURIComponent(id)}/picks`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) { bad++; console.log(`${id}: HTTP ${res.status} ${out.error ?? ''}`); continue; }
  console.log(`${id}: ${out.added ? `question round ${out.round}, ${out.findings} findings` : `left alone (${out.reason})`}`);
}
process.exit(bad ? 1 : 0);
