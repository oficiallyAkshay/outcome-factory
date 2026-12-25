// A page the owner judges (a question's `page`): an HTML file of the worktree and every local file it uses (pictures, videos, styles,
// scripts, linked local pages), kept in the blob store before the worktree goes. The page is served from its own origin
// (src/api.mjs, pageOrigin), never the engine's. Files are found by reading the page, so a path reached with `../` is kept the same.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, relative, resolve, sep, basename, posix } from 'node:path';

export const PAGE_TYPE = 'application/vnd.outcome-factory.page+json';
export const PAGE_BYTES = 100_000_000; // all the files of one page together
export const PAGE_FILES = 500;
const MARKUP = /\.html?$/i, STYLE = /\.css$/i;
export const TYPES = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.vtt': 'text/vtt',
};
// The no-token address a question's page opens at: its own host name, which reaches only that page and plays its videos. Never stored:
// the engine's port can change. `port` is the engine's port, or empty.
export const pageUrl = (page, port = '') => `http://${page.id}.page.localhost${port ? `:${port}` : ''}/${page.entry.split('/').map(encodeURIComponent).join('/')}`;
export const typeOfPage = f => TYPES[extname(f).toLowerCase()] ?? 'application/octet-stream';

const REMOTE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;
// Markup with the text of every script, comment and template blanked (newlines kept, so a line number still holds): code and strings
// that only look like a link are no link. The tag of a script, and its `src`, stay.
const blank = t => t.replace(/[^\n]/g, ' ');
const tagsOnly = text => text
  .replace(/<!--[\s\S]*?(?:-->|$)/g, blank)
  .replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>|$)/gi, (_, o, body, c) => o + blank(body) + c)
  .replace(/(<template\b[^>]*>)([\s\S]*?)(<\/template\s*>|$)/gi, (_, o, body, c) => o + blank(body) + c);
// The local files a page or a style names, each with its line: [{ ref, line }].
export function refLines(text, name) {
  const out = [];
  const src = MARKUP.test(name) ? tagsOnly(text) : text;
  const add = (r, at) => { const v = String(r ?? '').trim(); if (v && !REMOTE.test(v)) out.push({ ref: v.split(/[?#]/)[0], line: src.slice(0, at).split('\n').length }); };
  if (MARKUP.test(name)) {
    for (const m of src.matchAll(/\b(?:src|href|poster|data-src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) add(m[1] ?? m[2] ?? m[3], m.index);
    for (const m of src.matchAll(/\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) for (const part of (m[1] ?? m[2]).split(',')) add(part.trim().split(/\s+/)[0], m.index);
  }
  if (MARKUP.test(name) || STYLE.test(name)) {
    for (const m of src.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)) add(m[2], m.index);
    for (const m of src.matchAll(/@import\s+(['"])(.*?)\1/gi)) add(m[2], m.index);
  }
  return out.filter(o => o.ref);
}
export const refsOf = (text, name) => refLines(text, name).map(o => o.ref);

// The page `path` of the folder `dir`, with `title`, kept. Returns { page } (the record for the question, files already in the blob
// store) or { faults: { missing, outside, big, entry } } naming each file that stops it. `limit` is the size limit in bytes.
export function keepPage(db, dir, { path, title } = {}, { limit = PAGE_BYTES } = {}) {
  const faults = { missing: [], outside: [], big: null, entry: null, where: {} };
  const fail = () => ({ faults });
  let top;
  try { top = realpathSync(dir); } catch { faults.entry = String(path ?? ''); return fail(); }
  const entry = String(path ?? '');
  if (!entry || !MARKUP.test(entry)) { faults.entry = entry; return fail(); }
  const files = new Map(); // path from the folder (posix) -> { abs }
  const queue = [{ abs: resolve(top, entry), ref: entry }];
  const seen = new Set();
  let bytes = 0;
  while (queue.length) {
    const { abs, ref, at } = queue.shift();
    if (abs !== top && !abs.startsWith(top + sep)) { faults.outside.push(ref); continue; }
    let real;
    try { real = realpathSync(abs); } catch { faults.missing.push(ref); if (at) faults.where[ref] ??= at; continue; }
    if (real !== top && !real.startsWith(top + sep)) { faults.outside.push(ref); continue; }
    let st;
    try { st = statSync(real); } catch { faults.missing.push(ref); if (at) faults.where[ref] ??= at; continue; }
    if (!st.isFile()) { if (ref === entry) faults.missing.push(ref); continue; }
    if (seen.has(real)) continue;
    seen.add(real);
    const rel = relative(top, real).split(sep).join('/');
    bytes += st.size;
    if (bytes > limit || seen.size > PAGE_FILES) { faults.big = { bytes, limit, files: seen.size }; return fail(); }
    files.set(rel, real);
    if (MARKUP.test(real) || STYLE.test(real)) {
      const text = readFileSync(real, 'utf8');
      for (const { ref: r, line } of refLines(text, real)) {
        let decoded = r;
        try { decoded = decodeURIComponent(r); } catch { /* keep as written */ }
        queue.push({ abs: decoded.startsWith('/') ? resolve(top, `.${decoded}`) : resolve(dirname(real), decoded), ref: posix.normalize(`${posix.dirname(rel)}/${decoded}`).replace(/^\.\//, '') || decoded, at: `line ${line} of ${rel}` });
      }
    }
  }
  if (faults.missing.length || faults.outside.length) return fail();
  const map = {};
  for (const [rel, real] of files) map[rel] = db.putBlob(readFileSync(real), typeOfPage(rel));
  const entryRel = relative(top, realpathSync(resolve(top, entry))).split(sep).join('/');
  const id = db.putBlob(Buffer.from(JSON.stringify({ entry: entryRel, files: map })), PAGE_TYPE);
  return { page: { title: String(title ?? '').trim().slice(0, 120) || basename(entry).replace(/\.html?$/i, ''), id, entry: entryRel, files: map, count: files.size, bytes } };
}

// What an agent reads when its page cannot be kept.
export const pageFaults = ({ missing = [], outside = [], big = null, entry = null, where = {} }, limit = PAGE_BYTES) => [
  entry != null && `the page "${entry}" is not an HTML file of your folder`,
  missing.length && `the page uses files that are not there: ${[...new Set(missing)].map(m => (where[m] ? `${m} (${where[m]})` : m)).join(', ')}`,
  outside.length && `the page uses files outside your folder: ${[...new Set(outside)].join(', ')}`,
  big && `the page and its files are over ${limit / 1e6} MB (${Math.round(big.bytes / 1e6)} MB, ${big.files} files)`,
].filter(Boolean);
export const PAGE_BACK = (faults, limit) => `Your question names a page, and the engine cannot keep it: ${pageFaults(faults, limit).join('; ')}. Fix the page so that every file it uses is a file of your folder (and the whole page is under ${limit / 1e6} MB), do not commit it unless it belongs to the change, and ask again with "page": {"path", "title"}.`;

// The page record of a question body as the page origin reads it, or null.
export function pageOf(db, id) {
  const b = db.blob(id);
  if (b?.type !== PAGE_TYPE) return null;
  try { return JSON.parse(Buffer.from(b.data).toString('utf8')); } catch { return null; }
}

// A byte range of a stored file: { start, end } for a valid `Range` header, null for none, 'bad' for one that cannot be met.
export function rangeOf(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return header ? 'bad' : null;
  let start, end;
  if (m[1] === '') { const n = Number(m[2]); if (n === 0) return 'bad'; start = Math.max(0, size - n); end = size - 1; } else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
  return start > end || start >= size ? 'bad' : { start, end };
}

// A question that asks the owner to judge a page or a site names one the owner can open: a kept page or a preview. A localhost
// address or a path on this machine is no way to see the work (the owner's browser is not on this machine).
const LOCAL = /(?:\b(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?(?:\/[^\s"'`)]*)?|\bfile:\/\/[^\s"'`)]+|(?<![\w.])\/(?:Users|home|private|tmp|var\/folders)\/[^\s"'`)]+)/gi;
const HTML_PATH = /[\w./-]+\.html?\b/i;
const ABOUT_PAGE = /\b(?:pages?|sites?|web\s?sites?|screens?|layouts?|designs?|mock-?ups?|looks?)\b/i;
export function pageLack({ text = '', body = '', choices = [], page = null, preview = null } = {}, { html = false } = {}) {
  const all = [text, body, ...(choices ?? []).map(c => (typeof c === 'string' ? c : `${c?.label ?? ''} ${c?.description ?? ''}`))].map(String).join('\n');
  const faults = [];
  const local = [...new Set(all.match(LOCAL) ?? [])];
  if (local.length) faults.push(`your question gives ${local.slice(0, 3).map(l => `"${l.slice(0, 80)}"`).join(', ')}, a localhost address or a path on this machine, and the owner cannot open that`);
  const named = !!(page?.path || preview?.commit);
  if (!named && (local.length || HTML_PATH.test(all) || (html && ABOUT_PAGE.test(all)))) faults.push('it asks him to judge or pick from a page or a site, and names no page and no preview');
  return faults;
}
export const PAGE_ASK = (faults, text) => `The engine refused your question (${String(text ?? '').slice(0, 1500)}): ${faults.join('; ')}. `
  + 'Ask it again (status blocked) with the page the owner opens: "page": {"path": "<the HTML file in your folder>", "title": "<a short title>"}, or "preview": {"commit": "<the commit sha you pushed>"} when the repository has a preview command. Give pictures beside it, never in its place, and write no localhost address or path of this machine in the question.';

// The HTML files the branch adds or changes against the default branch, or [] when git cannot say.
export async function changedHtml(dir, exec) {
  if (!dir) return [];
  for (const base of ['origin/main', 'main', 'origin/master', 'master']) {
    try { return String(await exec(dir, ['diff', '--name-only', `${base}...HEAD`])).split('\n').filter(f => MARKUP.test(f)); } catch { /* next base */ }
  }
  return [];
}
