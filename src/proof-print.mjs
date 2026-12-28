// The fingerprint of a judged-text proof's evidence (owner, 2026-12-23: a read starts only when what it reads changed). Code reads
// each evidence source (src/proof-code-read.mjs READERS) and hashes the text with every time and run id left out, so the same source
// state read later under a new run gives the same fingerprint. The decision to read is plain code on that print and the last read.
import { createHash } from 'node:crypto';
import { READERS } from './proof-code-read.mjs';
import { backoff } from './until.mjs';
import { DAY } from './time.mjs';

export const PRINT = 'proofprint:';
export const RETRY_BASE = 5 * 60_000, RETRY_MAX = 6 * 3_600_000;
// A JSON key that holds a time, a run id or an identity that moves on each run, never the state the source shows.
const MOVING = /(^|_)(at|time|date|timestamp|created|updated|pushed|started|completed|finished|run_id|run_number|run_attempt|node_id|etag)$|^(id|run|runs|url|html_url|check_suite_id)$|_(id|url)$/i;
const TIME = /\b\d{1,2}:\d\d [AP]M\b(?: on \d{1,2} [A-Z][a-z]{2}\b(?: \d{4})?)?|\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?|\b\d{1,2}:\d\d:\d\d\b|\b\d{10,13}\b|\brun[ _-]?(?:id|number|#)?[ :=#]*\d+/gi;

function clean(v) {
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().filter(k => !MOVING.test(k)).map(k => [k, clean(v[k])]));
  return typeof v === 'string' ? v.replace(TIME, '') : v;
}
// A source's text as the state it shows: JSON without its moving keys, else the text without its times and run ids.
export function normalize(text) {
  const body = String(text ?? '');
  try { return JSON.stringify(clean(JSON.parse(body))); } catch { return body.replace(TIME, '').replace(/[ \t]+/g, ' ').trim(); }
}
const hash = s => createHash('sha256').update(s).digest('hex');

// The fingerprint of a judged proof's evidence list, or null when there is none or any item cannot be read (never a guess).
export async function fingerprint(source, ctx) {
  const list = source?.evidence;
  if (!Array.isArray(list) || !list.length) return null;
  const parts = [];
  for (const e of list) {
    const reader = READERS[e?.type];
    if (!reader || (['file', 'command'].includes(e.type) && ctx.onEngine === false)) return null;
    try { parts.push(normalize(await reader(e, ctx))); } catch { return null; }
  }
  return hash(JSON.stringify(parts));
}

const key = (outcome, l) => `${PRINT}${outcome}:${l.key ?? `#${l.line}`}`;
export const lastRead = (db, outcome, l) => { try { return db.kvJson(key(outcome, l)); } catch { return null; } };
// Keep what the read gave: the fingerprint of a good read (`print` null for a legacy proof with no evidence), or a failure with its count.
export function noteRead(db, outcome, l, { print = null, ok, now = db.now() }) {
  const was = lastRead(db, outcome, l);
  db.kvJson(key(outcome, l), ok ? { print, at: now } : { print: was?.print ?? null, at: now, failed: (was?.failed ?? 0) + 1, ...(was?.okAt ?? was?.at ? { okAt: was.okAt ?? was.at } : {}) });
}

// A last read from before the proof's last change of source or machine answered the old proof: it counts for nothing.
export const staleRead = (l, was) => !!was && (l.edits ?? []).some(e => e.at >= was.at && e.changes?.some(c => c.field === 'source' || c.field === 'readOn'));
// The earliest a judged proof with no fingerprint can be read again, or null when nothing holds it back: only a read that counts holds it.
export function dayGate(db, outcome, l) {
  const was = lastRead(db, outcome, l);
  return !was || was.failed || was.print || staleRead(l, was) ? null : was.at + DAY;
}

// Whether a judged proof is read now: { read: true } or { read: false, why }. `print` is its evidence fingerprint now (null: none named,
// or code cannot read it). First read: yes. After a failed read: only after the back-off. A proof with a fingerprint: only when it
// changed. A proof with none (old, or unreadable evidence): at most once a day.
export function decideRead(db, outcome, l, print, now = db.now()) {
  const was = staleRead(l, lastRead(db, outcome, l)) ? null : lastRead(db, outcome, l);
  if (!was) return { read: true };
  if (was.failed) return now >= was.at + backoff(was.failed, RETRY_BASE, RETRY_MAX) ? { read: true } : { read: false, why: 'waiting after a failed read' };
  if (print && was.print) return print !== was.print ? { read: true } : { read: false, why: 'its evidence did not change' };
  const next = was.at + DAY;
  return now >= next ? { read: true } : { read: false, why: 'no evidence named: read at most once a day', next };
}
