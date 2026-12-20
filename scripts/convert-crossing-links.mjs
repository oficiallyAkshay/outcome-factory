#!/usr/bin/env node
// Turn each open link between tickets of two outcomes into one link between the outcomes (src/old-links.mjs), through the running
// engine's blockers route, so the tracker and the board change together. Prints counts and ids only. A second run changes nothing.
// Usage: node scripts/convert-crossing-links.mjs [--api http://127.0.0.1:7436] [--token <token>] [--dry-run]
// The token defaults to the one in ~/.outcome-factory/engine.json. Run it with --dry-run first.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { planCrossingFix, crossingReport, applyCrossingFix } from '../src/old-links.mjs';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args[i + 1]; };
const dry = args.includes('--dry-run');
const api = flag('--api', 'http://127.0.0.1:7436');
const token = flag('--token', null) ?? (() => { try { return JSON.parse(readFileSync(join(homedir(), '.outcome-factory', 'engine.json'), 'utf8')).token; } catch { return null; } })();
if (!token) { console.error('give a token (or have ~/.outcome-factory/engine.json)'); process.exit(2); }

const call = async (path, init = {}) => {
  const res = await fetch(`${api}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`HTTP ${res.status} ${out.error ?? ''}`);
  return { out, total: Number(res.headers.get('x-total-count')) };
};
const tickets = [];
for (let total = Infinity; tickets.length < total;) {
  const page = await call(`/api/tickets?limit=500&offset=${tickets.length}`);
  if (!page.out.length) break;
  tickets.push(...page.out);
  total = page.total;
}

const plan = planCrossingFix(tickets);
const r = crossingReport(plan);
console.log(`${dry ? 'dry run: ' : ''}${tickets.length} tickets read; links converted ${r.linksConverted}, outcome links made ${r.outcomeLinks}, tickets that newly wait ${r.newlyWait}, skipped loops ${r.skipped}`);
for (const l of r.lines) console.log(`  ${l}`);
if (dry) process.exit(0);
const failed = await applyCrossingFix(plan, (id, body) => call(`/api/tickets/${encodeURIComponent(id)}/blockers`, { method: 'PUT', body: JSON.stringify(body) }));
for (const f of failed) console.log(`  failed ${f.waiter} waits on ${f.blocker}: ${f.error}`);
process.exit(failed.length ? 1 : 0);
