// Refuses a design drawing that is made up before a reviewer is spent on it (a real run: agents hand-wrote a small mock page and put a
// generated checker pattern where a real picture belongs; three reviews failed on it). A drawn screen is
// <dir>/.report/design/<id>/index.html. Three faults, worst first per screen:
//   a. (not for a redesign, src/roles.mjs redesigns, which must keep the app's style tokens) the page is a mock: for a change to an existing screen it keeps under half of the structure of the running app's saved page
//      (class names; when those are renamed, element names, ids and nesting)
//   b. a raster picture with no real source: not a copy of the app's own picture, not a file of the repository or the ticket, not named
//      in draw.content with a real `from`
//   c. a made-up pattern as a background (repeating gradient, or a tiled conic one; for a change, also stacked gradients) no saved page has
// A third refusal ends the run: in doubt, a drawing passes.
// Reads files, never throws: a missing or odd file is skipped. A screen with no drawn page gives no fault here.
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';

const RASTER = /\.(?:png|jpe?g|webp|gif|avif)$/i;
const DATA_RASTER = /^data:image\/(?:png|jpe?g|webp|gif|avif)\b/i;
const MADE_UP = /\b(?:made-up|made up|generated|placeholder|checker|mock|dummy|fake|sample pattern|lorem)\b/i;
const MIN_TOKENS = 12;
const LIST_MAX = 5;

const text = file => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
const bytes = file => { try { return readFileSync(file); } catch { return null; } };
const sha = buf => createHash('sha256').update(buf).digest('hex');
const bare = ref => String(ref).split(/[?#]/)[0];
const norm = s => String(s).replace(/\s+/g, '').toLowerCase();
const isLocal = ref => ref && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref);

// Structural tokens: each element name, name.class for each class, #id. Script, style and comments are left out.
export function tokensOf(html) {
  const out = new Set();
  const body = String(html).replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '');
  for (const m of body.matchAll(/<([a-zA-Z][\w-]*)([^>]*)>/g)) {
    const name = m[1].toLowerCase();
    out.add(name);
    const cls = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[2]);
    for (const c of (cls?.[1] ?? cls?.[2] ?? '').split(/\s+/).filter(Boolean)) out.add(`${name}.${c}`);
    const id = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[2]);
    const v = (id?.[1] ?? id?.[2] ?? '').trim();
    if (v) out.add(`#${v}`);
  }
  return out;
}

const linkedCss = (html, base) => {
  const out = [];
  for (const m of String(html).matchAll(/<link\b[^>]*>/gi)) {
    if (!/\brel\s*=\s*["']?[^"'>]*stylesheet/i.test(m[0])) continue;
    const h = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[0]);
    const href = bare(h?.[1] ?? h?.[2] ?? '');
    if (isLocal(href)) out.push(join(base, href));
  }
  return out;
};

// Every css text the page uses: its style blocks and attributes, the css it links, and the shared css.
function cssOf(html, pageDir, shared) {
  const texts = [];
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) texts.push({ css: m[1], base: pageDir });
  for (const m of html.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) texts.push({ css: m[1] ?? m[2], base: pageDir });
  const files = new Set(linkedCss(html, pageDir));
  try { for (const f of readdirSync(shared)) if (f.endsWith('.css')) files.add(join(shared, f)); } catch { /* no shared css */ }
  for (const f of files) { const t = text(f); if (t != null) texts.push({ css: t, base: dirname(f), file: f }); }
  return texts;
}

// The same page by its frame: element names, ids and parent>child names. A build that renames every class still keeps these.
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const markup = html => String(html).replace(/<!--[\s\S]*?-->/g, '').replace(/(<(script|style)\b[^>]*>)[\s\S]*?<\/\2\s*>/gi, '$1</$2>');
function frameOf(html) {
  const out = new Set(), open = [];
  for (const m of markup(html).matchAll(/<(\/?)([a-zA-Z][\w-]*)([^>]*)>/g)) {
    const name = m[2].toLowerCase();
    if (m[1]) { const i = open.lastIndexOf(name); if (i >= 0) open.length = i; continue; }
    out.add(name);
    if (open.length) out.add(`${open[open.length - 1]}>${name}`);
    const id = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[3]);
    const v = (id?.[1] ?? id?.[2] ?? '').trim();
    if (v) out.add(`#${v}`);
    if (!VOID.has(name) && !m[3].endsWith('/')) open.push(name);
  }
  return out;
}

const share = (want, have) => { let kept = 0; for (const t of want) if (have.has(t)) kept++; return want.size ? kept / want.size : 0; };

// The names of the css custom properties a page declares: the app's own colours, sizes and type.
const MIN_STYLE = 8;
const styleTokens = csss => new Set(csss.flatMap(({ css }) => [...css.matchAll(/(?:^|[{;\s])(--[\w-]+)\s*:/g)].map(m => m[1])));

// A small shell whose script builds the page holds nothing to compare.
const BUILDS = /\b(?:innerHTML|insertAdjacentHTML|createElement|appendChild|replaceChildren|createRoot|document\.write)\b|\.(?:append|prepend|render|mount)\(/;
const scriptBuilt = html => (markup(html).match(/<[a-zA-Z]/g) || []).length < MIN_TOKENS
  && [...String(html).matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].some(m => /\bsrc\s*=/i.test(m[1]) || BUILDS.test(m[2]));

// Raster references the page shows: [{ ref, base }].
function rasterRefs(html, pageDir, csss) {
  const refs = [];
  const add = (ref, base) => { ref = String(ref ?? '').trim(); if (ref && (DATA_RASTER.test(ref) || (isLocal(ref) && RASTER.test(bare(ref))))) refs.push({ ref, base }); };
  for (const m of html.matchAll(/\b(?:src|poster|data-src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) add(m[1] ?? m[2], pageDir);
  for (const m of html.matchAll(/\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) for (const p of (m[1] ?? m[2]).split(/,\s+/)) add(p.trim().split(/\s+/)[0], pageDir);
  const urls = (t, base) => { for (const m of t.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gi)) add(m[2], base); };
  urls(html, pageDir);
  for (const c of csss) urls(c.css, c.base);
  for (const m of html.matchAll(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script\s*>/gi))
    for (const s of m[1].matchAll(/(["'`])([^"'`\n]*?\.(?:png|jpe?g|webp|gif|avif)(?:[?#][^"'`\n]*)?)\1/gi)) add(s[2], pageDir);
  return refs;
}

function dataBytes(ref) {
  const i = ref.indexOf(',');
  if (i < 0) return null;
  try { return /;base64/i.test(ref.slice(0, i)) ? Buffer.from(ref.slice(i + 1), 'base64') : Buffer.from(decodeURIComponent(ref.slice(i + 1))); } catch { return null; }
}

function filesUnder(dir) {
  const out = [];
  try { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) out.push(...filesUnder(p)); else out.push(p); } } catch { /* none */ }
  return out;
}

const trail = p => String(p).replace(/\\/g, '/').replace(/^(?:\.{0,2}\/)+/, '');
const same = (ref, file) => { const a = trail(bare(ref)), b = trail(bare(file)); return !!a && !!b && (basename(a) === basename(b) || a.endsWith(b) || b.endsWith(a)); };
// A source that names a path (a slash or a file extension) is a file, whatever words the file's name holds.
const PATH = /[^\s/]\/[^\s/]|[\w-]\.[a-z]{2,5}\b/i;
const madeUp = from => { const f = String(from ?? '').trim(); return !f || (!PATH.test(f) && MADE_UP.test(f)); };

// A tile is what turns one gradient into a checker: a size or a repeat beside it, in the same rule or in the shorthand.
const TILE = /background-size\s*:(?!\s*(?:cover|contain|auto|100%))|background-repeat\s*:(?!\s*no-repeat)/i;
const shortTile = value => {
  let rest = value;
  while (/\([^()]*\)/.test(rest)) rest = rest.replace(/\([^()]*\)/g, '');
  return /\/\s*(?!100%)\d|(?<![\w-])(?:repeat|repeat-x|repeat-y|round|space)(?![\w-])/i.test(rest);
};

const gradientsOf = csss => {
  const out = new Map();
  for (const { css } of csss) for (const rule of css.split(/[{}]/)) for (const m of rule.matchAll(/\bbackground(?:-image)?\s*:\s*([^;}]*)/gi)) {
    const value = m[1].replace(/\s+/g, ' ').trim(), key = norm(value);
    if (!/-gradient\(/.test(key)) continue;
    out.set(key, { value, tiled: !!out.get(key)?.tiled || TILE.test(rule) || shortTile(value) });
  }
  return out;
};

export function realFaults({ dir, screens = [], brief = {}, draw = {}, tracked = () => false, redesign = false }) {
  const faults = [];
  const designDir = join(dir, '.report', 'design');
  const today = new Set(), todayCss = [];
  for (const f of filesUnder(join(designDir, 'today'))) {
    const b = bytes(f);
    if (!b) continue;
    today.add(sha(b));
    if (/\.css$/i.test(f)) todayCss.push(b.toString('utf8'));
    else if (/\.html?$/i.test(f)) todayCss.push(...cssOf(b.toString('utf8'), dirname(f), '').map(c => c.css));
  }
  // Bytes copied from the running app or from the repository are proven, whatever the drawing says of them.
  const proven = buf => { if (today.has(sha(buf))) return true; try { return !!tracked(buf); } catch { return false; } };
  const content = Array.isArray(draw?.content) ? draw.content.filter(c => c && typeof c === 'object') : [];
  const change = String(brief?.path ?? '').trim().toLowerCase() === 'change';
  const shared = join(designDir, 'shared');
  for (const screen of screens) {
    const id = String(screen?.id ?? '');
    const pageFile = join(designDir, id, 'index.html');
    const html = text(pageFile);
    if (html == null) continue;
    const pageDir = dirname(pageFile);
    const add = t => faults.push({ screen: id, text: t });
    const entry = change ? (Array.isArray(brief.today) ? brief.today : []).find(e => String(e?.screen) === id && !e.new && e.page) : null;
    const savedFile = entry ? join(dir, String(entry.page)) : null;
    const saved = savedFile ? text(savedFile) : null;

    // a. the page is a mock. A redesign changes the structure on purpose: it is held to the app's own style instead (a2).
    if (saved != null && !redesign && !scriptBuilt(html)) {
      const want = tokensOf(saved);
      if (want.size >= MIN_TOKENS) {
        let kept = share(want, tokensOf(html));
        if (kept < 0.5) kept = Math.max(kept, share(frameOf(saved), frameOf(html)));
        const pct = Math.round(100 * kept);
        if (kept < 0.5) add(`the page is a mock: it keeps ${pct}% of the running app's saved page ${entry.page}. Copy the saved page and change only what the ticket names`);
      }
    }

    const csss = cssOf(html, pageDir, shared);
    const savedCss = saved != null ? cssOf(saved, dirname(savedFile), '') : [];

    // a2. a redesign in a style that is not the app's: it drops most of the app's style tokens
    if (saved != null && redesign) {
      const want = styleTokens(savedCss), kept = share(want, styleTokens(csss));
      if (want.size >= MIN_STYLE && kept < 0.5) add(`the page is not in the app's own style: it keeps ${Math.round(100 * kept)}% of the style tokens of the running app's saved page ${entry.page}. Use the app's own style and parts; the layout may change`);
    }

    // b. made-up pictures. A reference the saved page holds too is the app's own.
    const held = new Set(saved != null ? rasterRefs(saved, dirname(savedFile), savedCss).map(r => DATA_RASTER.test(r.ref) ? r.ref : trail(bare(r.ref))) : []);
    const unsourced = [], seen = new Set();
    for (const { ref, base } of rasterRefs(html, pageDir, csss)) {
      const data = DATA_RASTER.test(ref);
      if (held.has(data ? ref : trail(bare(ref))) || (data && saved?.includes(ref))) continue;
      // A path that does not resolve beside the page (a root path, or one with too many ../) is read from the repository root.
      const buf = data ? dataBytes(ref) : (bytes(join(base, bare(ref))) ?? bytes(join(dir, trail(bare(ref)))));
      if ((data && (!buf || buf.length <= 1024)) || (buf && proven(buf))) continue;
      const label = data ? `${ref.slice(0, ref.indexOf(',') + 1)}… (${buf.length} bytes)` : trail(bare(ref));
      if (seen.has(label)) continue;
      seen.add(label);
      const hit = content.find(c => c.file && (data ? c.file === label || ref.startsWith(String(c.file)) : same(ref, c.file)));
      if (hit) { if (madeUp(hit.from)) add(`${label} is declared in design.content with a source that says it is made up or says nothing (${JSON.stringify(String(hit.from ?? ''))}). Name where it really came from, or take a real picture`); continue; }
      unsourced.push(label);
    }
    if (unsourced.length) {
      const shown = unsourced.slice(0, LIST_MAX).join(', '), more = unsourced.length - LIST_MAX;
      add(`${shown}${more > 0 ? ` and ${more} more` : ''} ${unsourced.length > 1 ? 'have' : 'has'} no source. Name in design.content where it came from (the running app, a file of the repository or of the ticket), or take a real one`);
    }

    // c. made-up background patterns
    const own = norm([saved ?? '', ...savedCss.map(c => c.css), ...todayCss].join('\n'));
    const declared = content.some(c => c.file === 'css' && !madeUp(c.from));
    // A style file copied from the app or the repository is the app's own style.
    const drawn = csss.filter(c => { const b = c.file && bytes(c.file); return !b || !proven(b); });
    if (!declared) for (const [key, { value, tiled }] of gradientsOf(drawn)) {
      const pattern = /repeating-(?:linear|radial|conic)-gradient\(/.test(key) || (tiled && /conic-gradient\(/.test(key));
      const layered = change && (key.match(/-gradient\(/g) || []).length >= 2;
      if (!pattern && !layered) continue;
      if (own.includes(key)) continue;
      add(`a made-up pattern stands in as a background (${value.slice(0, 80)}). Show the app's real or test content. A style of the real app is declared in design.content as {"file":"css","from":"<repository file>"}`);
    }
  }
  return faults;
}

export const REAL_BACK = faults => [
  'The drawing was refused before a review: it holds made-up parts.',
  ...faults.map(f => `- ${f.screen}: ${f.text}`),
  "Take each background and picture from the running app with its real or test content. When the app cannot run on this machine, end blocked, say so and name what is missing in needs. Then take the pictures of the changed screens again and send the whole RESULT line again.",
].join('\n');
