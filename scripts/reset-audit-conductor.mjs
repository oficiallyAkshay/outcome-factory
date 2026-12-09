#!/usr/bin/env node
// Reset an audit conductor through the engine's own route (POST /api/tickets/:id/audit-reset): every audit under the full-audit
// conductor is taken back for its pick, and the conductor waits for that full audit. A repeat changes nothing.
// Usage: node scripts/reset-audit-conductor.mjs [--api http://127.0.0.1:7436] [--token <token>] [--line <n>] <conductor id> <full-audit conductor id>
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args.splice(i, 2)[1]; };
const api = flag('--api', 'http://127.0.0.1:7436');
const line = flag('--line', null);
const token = flag('--token', null) ?? (() => { try { return JSON.parse(readFileSync(join(homedir(), '.outcome-factory', 'engine.json'), 'utf8')).token; } catch { return null; } })();
const [conductor, audits] = args;
if (!conductor || !audits || !token) { console.error('give the conductor id, the full-audit conductor id and a token (or have ~/.outcome-factory/engine.json)'); process.exit(2); }
const res = await fetch(`${api}/api/tickets/${encodeURIComponent(conductor)}/audit-reset`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ audits, ...(line ? { line: Number(line) } : {}) }) });
const out = await res.json().catch(() => ({}));
if (!res.ok) { console.log(`HTTP ${res.status} ${out.error ?? ''}`); process.exit(1); }
console.log(JSON.stringify(out));
