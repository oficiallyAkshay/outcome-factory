// What's new: the website page that lists every note of the notes feed (schemas/notes.json), newest first, with its motion.
// The look is the owner's pick (docs/design/notes-whats-new.md, screen 11): a vertical timeline, version and date on the
// left rail, one row per note with its picture on the left and its title and sentence on the right. Every note in the feed
// is a new power a user feels, so no note is grouped by who feels it and none carries a tag (docs/design/illustrations.md).
// The deploy (.github/workflows/pages.yml) puts the latest release's notes.json beside this page. With reduced motion on,
// a motion is shown as a still: a video does not play and shows its first frame, a GIF is frozen on its first frame.
// render() takes data and returns markup, so a test builds the page from a fixture feed (tests/whats-new-page.test.mjs).

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const VIDEO = /\.(mp4|webm|mov)(?:[?#].*)?$/i;

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const parts = v => String(v).split('.').map(Number);
const newer = (a, b) => { const x = parts(a), y = parts(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i]; return 0; };
const day = d => { const [y, m, dd] = String(d).split('-').map(Number); return MONTHS[m - 1] ? `${MONTHS[m - 1]} ${dd}, ${y}` : esc(d); };
// A line's `code` spans, as the release notes write them, shown as code (after escaping).
const line = s => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');

// The feed's entries, newest version first; entries of one version keep the feed's order.
export const ordered = feed =>
  (feed?.entries ?? []).map((e, i) => [e, i]).sort(([a, i], [b, j]) => newer(a.version, b.version) || i - j).map(([e]) => e);

// The picture of one note. A motion moves unless reduced; a still never moves; a note with no media gets none.
export function media(m, { reduced = false } = {}) {
  if (!m || m.kind === 'none' || !/^https:\/\//.test(m.url ?? '')) return '';
  const url = esc(m.url);
  if (m.kind === 'still') return `<img class="wn-media" data-kind="still" src="${url}" alt="" loading="lazy" decoding="async">`;
  if (VIDEO.test(m.url)) {
    return reduced
      ? `<video class="wn-media" data-kind="motion" data-still src="${url}#t=0.1" muted playsinline preload="metadata"></video>`
      : `<video class="wn-media" data-kind="motion" src="${url}" muted loop playsinline autoplay preload="metadata"></video>`;
  }
  return `<img class="wn-media" data-kind="motion"${reduced ? ' data-still' : ''} src="${url}" alt="" loading="lazy" decoding="async">`;
}

// The page's timeline: one block per version, one row per note.
export function render(feed, { reduced = false } = {}) {
  const groups = [];
  for (const e of ordered(feed)) {
    const last = groups.at(-1);
    if (last?.version === e.version) last.notes.push(e); else groups.push({ version: e.version, date: e.date, notes: [e] });
  }
  if (!groups.length) return '<p class="wn-state">No notes yet.</p>';
  return groups.map(g => `<section class="wn-rel" aria-label="Version ${esc(g.version)}">
<div class="wn-ver"><b>${esc(g.version)}</b><time datetime="${esc(g.date)}">${day(g.date)}</time></div><div class="wn-rail" aria-hidden="true"><i></i></div>
<ol class="wn-rows">${g.notes.map(n => {
    const pic = media(n.media, { reduced });
    return `<li class="wn-row" data-version="${esc(n.version)}" data-media="${esc(n.media?.kind ?? 'none')}"><div class="wn-thumb${pic ? '' : ' wn-none'}">${pic}</div><div>${n.title ? `<h3 class="wn-name">${esc(n.title)}</h3>` : ''}<p class="wn-line">${line(n.line)}</p></div></li>`;
  }).join('')}</ol></section>`).join('\n');
}

// Freezes a GIF on its first frame: the image is drawn once on a canvas that takes its place.
function freeze(img) {
  const still = () => {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    c.className = img.className; c.dataset.kind = img.dataset.kind; c.dataset.still = '';
    c.getContext('2d').drawImage(img, 0, 0);
    img.replaceWith(c);
  };
  if (img.complete && img.naturalWidth) still(); else img.addEventListener('load', still, { once: true });
}

if (typeof document !== 'undefined') {
  const list = document.querySelector('#notes');
  const query = matchMedia('(prefers-reduced-motion: reduce)');
  let feed = null;
  const show = () => {
    list.innerHTML = render(feed, { reduced: query.matches });
    if (query.matches) for (const img of list.querySelectorAll('img[data-still]')) freeze(img);
  };
  const load = () => {
    list.innerHTML = '<p class="wn-state">Loading the notes…</p>';
    const slow = setTimeout(() => { if (!feed) fail(); }, 10000);
    fetch('notes.json', { cache: 'no-cache' })
      .then(r => { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then(f => { clearTimeout(slow); feed = f; show(); })
      .catch(() => { clearTimeout(slow); fail(); });
  };
  const fail = () => {
    list.innerHTML = '<p class="wn-state">Could not load the notes. <button type="button" class="wn-retry">Try again</button></p>';
    list.querySelector('.wn-retry').addEventListener('click', load, { once: true });
  };
  query.addEventListener('change', () => { if (feed) show(); });
  load();
  if (location.hostname.endsWith('.github.io')) {
    const repo = `https://github.com/${location.hostname.split('.')[0]}/${location.pathname.split('/')[1]}`;
    for (const a of document.querySelectorAll('a[data-repo]')) a.href = a.dataset.repo ? `${repo}/${a.dataset.repo}` : repo;
  }
}
