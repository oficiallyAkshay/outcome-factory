// Each kept page (a question's `page`, src/pages.mjs) is loaded once in a real headless Chrome and gets one record: the page, its
// address, the time, loaded or not and why not. `questions check pages` counts the records (docs/reference/questions.md). The records sit
// in the engine's key-value store; nothing else changes them. The load runs when the engine starts and again each minute, so a page
// kept since then gets its record within a minute. The browser is handed in (`load`), so a test never starts one.
import { posix } from 'node:path';
import { pageOf, pageUrl, pageName, PAGE_TYPE } from './pages.mjs';

const REC = 'page-load:', PLANTED = 'page-planted:', BEFORE = 'page-before:', SEEN = 'page-load:since', CURSOR = 'page-cursor';
export const PLANTED_TICKET = 'planted-pages';
export const LOAD_MS = 20_000; // a load is given this long
const LABEL = 63, PART = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

// Why the host of an address breaks the name rules, or ''. Each host part is at most 63 characters of lower case letters, digits and
// inner hyphens.
export function hostFault(address) {
  let host;
  try { host = new URL(address).hostname; } catch { return 'the address is not an address'; }
  for (const part of host.split('.')) {
    if (part.length > LABEL) return `the host part "${part.slice(0, 20)}..." has ${part.length} characters, over ${LABEL}`;
    if (!PART.test(part)) return `the host part "${part}" breaks the name rules`;
  }
  return '';
}

// The text of a stored file of a page, or ''.
const textOf = (db, hash) => { const b = hash && db.blob(hash); return b ? Buffer.from(b.data).toString('utf8') : ''; };
const titleOf = html => { const m = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html); return m ? m[1].replace(/\s+/g, ' ').trim() : null; };

// What a load must show for a page: its own title, whether it has a video and the second local page its first link opens.
function specOf(db, page) {
  const rec = pageOf(db, page.id);
  if (!rec) return null;
  const html = textOf(db, rec.files?.[rec.entry]);
  const spec = { title: titleOf(html), video: /<video\b/i.test(html), link: null };
  const m = /<a\b[^>]*\bhref\s*=\s*["']([^"'#?:]+\.html?)["']/i.exec(html);
  if (m) {
    const to = posix.normalize(posix.join(posix.dirname(rec.entry), m[1]));
    if (to !== rec.entry && rec.files?.[to]) spec.link = { href: m[1], title: titleOf(textOf(db, rec.files[to])) };
  }
  return spec;
}

// The verdict on one load: why it is not loaded, or ''.
function judgeLoad(spec, got, address) {
  const host = hostFault(address);
  if (host) return host;
  if (!spec) return 'the page is not in the store';
  if (spec.title == null) return 'the page has no title of its own';
  if ((got?.title ?? '') !== spec.title) return `Chrome shows the title "${String(got?.title ?? '').slice(0, 60)}", not the page's own "${spec.title.slice(0, 60)}"`;
  if (spec.video && !got.playing) return 'the video never reaches the playing state';
  if (spec.link && (got.linkTitle ?? '') !== (spec.link.title ?? '')) return `the link to ${spec.link.href} opens a page titled "${String(got.linkTitle ?? '').slice(0, 60)}", not "${String(spec.link.title ?? '').slice(0, 60)}"`;
  return '';
}

// Every kept page of the question entries after `after` (0: all): { ticket, page } of the questions, then the planted ones.
export function keptPages(db, after = 0) {
  const out = [];
  for (const e of db.entriesAfter(after, { kind: 'question' })) if (e.body?.page?.id) out.push({ ticket: e.ticket, page: e.body.page });
  for (const k of db.kvKeys(PLANTED)) { const v = db.kvJson(k); out.push({ ticket: v.ticket, page: v.page, before: v.before, planted: true }); }
  const seen = new Set();
  return out.filter(p => !seen.has(`${p.ticket}:${p.page.id}`) && seen.add(`${p.ticket}:${p.page.id}`));
}

const recordOf = (db, ticket, id) => { const v = db.kv(`${REC}${ticket}:${id}`); return v ? JSON.parse(v) : null; };
export const records = db => [...db.kvPrefixed(REC)].filter(([k]) => k !== SEEN).map(([, v]) => JSON.parse(v)).sort((a, b) => a.at - b.at || (a.page < b.page ? -1 : 1));

// The pages kept before this rule first ran are the ones kept before the address change: marked once, at the first run.
function markBefore(db) {
  if (db.kv(SEEN) != null) return;
  for (const e of db.entriesAfter(0, { kind: 'question' })) if (e.body?.page?.id) db.kv(`${BEFORE}${e.body.page.id}`, '1');
  db.kv(SEEN, '1');
}

// Loads each kept page with no record, one at a time, and stores its record. `load(address, spec)` answers { title, playing, linkTitle }
// or throws. Returns the records made. A page that is not in the store gets a failed record at once.
export async function loadKept(db, { port, load, now = () => db.now() }) {
  markBefore(db);
  const made = [];
  // Only the questions after the last one scanned: each page before it already has a record, made or failed.
  const cursor = Number(db.kv(CURSOR) ?? 0), last = db.entrySeq?.() ?? null;
  for (const { ticket, page, before, planted } of keptPages(db, cursor)) {
    if (recordOf(db, ticket, page.id)) continue;
    const address = pageUrl(page, port, pageName(db, ticket, page));
    const spec = specOf(db, page);
    let why;
    const bad = hostFault(address) || (spec ? '' : 'the page is not in the store');
    if (bad) why = bad;
    else { try { why = judgeLoad(spec, await load(address, spec), address); } catch (e) { why = `Chrome did not load it: ${String(e?.message ?? e).split('\n')[0]}`; } }
    const rec = { ticket, page: page.id, address, at: now(), loaded: !why, why, title: String(page.title ?? ''), video: !!spec?.video, link: !!spec?.link, before: !!(before ?? db.kv(`${BEFORE}${page.id}`)), planted: !!planted };
    db.kvJson(`${REC}${ticket}:${page.id}`, rec);
    made.push(rec);
  }
  db.kv(CURSOR, String(last));
  return made;
}

const CASES = [
  ['a page kept before the address change', r => r.before],
  ['a page with a video', r => r.video],
  ['a page that links to a second local page', r => r.link],
  ['a title of 120 characters', r => r.title.length >= 120],
  ['a title with no Latin letter', r => !/[A-Za-z]/.test(r.title)],
];

// { count, why }: the newest records in a row that loaded. 0 while a kept page has no record or a case is missing. `why` has one line
// for each page with no record, each failed record and each missing case.
export function pageOpens(db) {
  const recs = records(db), why = [], loaded = recs.filter(r => r.loaded);
  let count = 0;
  for (const r of recs) {
    if (r.loaded) count++;
    else { count = 0; why.push(`${new Date(r.at).toISOString()} ${r.ticket} ${r.page.slice(0, 12)}: ${r.why}`); }
  }
  const missing = [];
  for (const { ticket, page } of keptPages(db)) if (!recordOf(db, ticket, page.id)) missing.push(`missing: no record for the page ${page.id.slice(0, 12)} of ${ticket}`);
  const per = new Map();
  for (const r of loaded) per.set(r.ticket, (per.get(r.ticket) ?? 0) + 1);
  if (![...per.values()].some(n => n >= 2)) missing.push('missing: no two pages on one ticket');
  for (const [name, f] of CASES) if (!loaded.some(f)) missing.push(`missing: no ${name}`);
  return { count: missing.length ? 0 : count, why: [...missing, ...why] };
}

// ---- the planted ticket: test pages for the cases real questions do not hold yet. It is no ticket and shows nowhere in the app.
// A silent second of sound, played by a <video> element: the playing state needs no picture.
const silence = () => { const n = 8000, b = Buffer.alloc(44 + n); b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24); b.writeUInt32LE(8000, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(n, 40); b.fill(128, 44); return b; };
const html = (title, body = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;
const PLANTS = [
  { key: 'before', title: 'Planted old page', before: true },
  { key: 'long', title: `Planted long title ${'x'.repeat(120)}`.slice(0, 120) },
  { key: 'plain', title: 'ページのだい', },
  { key: 'video', title: 'Planted video page', body: '<video src="clip.wav" autoplay muted loop></video>', extra: { 'clip.wav': [silence(), 'audio/wav'] } },
  { key: 'link', title: 'Planted link page', body: '<a href="second.html">second</a>', extra: { 'second.html': [Buffer.from(html('Planted second page')), 'text/html; charset=utf-8'] } },
];
// Keeps the planted pages (once: a page already kept stays). Their questions are no tickets and no list reads them.
export function plantPages(db) {
  for (const p of PLANTS) {
    if (db.kv(`${PLANTED}${p.key}`)) continue;
    const files = { 'index.html': db.putBlob(Buffer.from(html(p.title, p.body ?? '')), 'text/html; charset=utf-8') };
    for (const [name, [data, type]] of Object.entries(p.extra ?? {})) files[name] = db.putBlob(data, type);
    const id = db.putBlob(Buffer.from(JSON.stringify({ entry: 'index.html', files })), PAGE_TYPE);
    db.kvJson(`${PLANTED}${p.key}`, { ticket: PLANTED_TICKET, before: !!p.before, page: { title: p.title, id, entry: 'index.html', files, count: Object.keys(files).length, bytes: 0 } });
  }
}
