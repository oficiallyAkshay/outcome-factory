// What's new: the website page that lists every note of the notes feed (schemas/notes.json), newest first, with its picture.
// The look is the owner's pick (docs/design/notes-whats-new.md, screen 11): a vertical timeline, version and date on the
// left rail, one row per note with its picture on the left and its title and sentence on the right. Every note in the feed
// is a new power a user feels, so no note is grouped by who feels it and none carries a tag (docs/design/illustrations.md).
// The deploy (.github/workflows/pages.yml) puts the latest release's notes.json beside this page, with the pictures it links. Each row is the feed
// entry's title, sentence and picture, the same note the app shows; the site holds no notes of its own. A picture is drawn
// and never moves (docs/design/illustrations.md), so reduced motion changes nothing here.
// render() takes data and returns markup, so a test builds the page from a fixture feed (tests/whats-new-page.test.mjs).

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const parts = v => String(v).split('.').map(Number);
const newer = (a, b) => { const x = parts(a), y = parts(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i]; return 0; };
const day = d => { const [y, m, dd] = String(d).split('-').map(Number); return MONTHS[m - 1] ? `${MONTHS[m - 1]} ${dd}, ${y}` : esc(d); };
// A line's `code` spans, as the release notes write them, shown as code (after escaping).
const line = s => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');

// The feed's entries, newest version first; entries of one version keep the feed's order.
export const ordered = feed =>
  (feed?.entries ?? []).map((e, i) => [e, i]).sort(([a, i], [b, j]) => newer(a.version, b.version) || i - j).map(([e]) => e);

// A release file comes back from GitHub as application/octet-stream with no CORS headers, so no browser draws it in an <img>.
// The deploy copies each release picture the feed links to notes/<tag>/<file> beside this page; the page links that copy.
// The file name rule matches the deploy's (.github/workflows/pages.yml), which skips any other name.
const RELEASE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/download\/([\w.-]+)\/([\w.-]+)$/;
export const local = url => { const m = RELEASE.exec(url ?? ''); return m ? `notes/${m[1]}/${m[2]}` : url; };

// The picture of one note: the drawn picture the feed links (it never moves), from the site's copy of a release file; a note
// with none gets none.
export const picture = (url, alt = '') => /^https:\/\//.test(url ?? '') ? `<img class="wn-media" src="${esc(local(url))}" alt="${esc(alt)}" loading="lazy" decoding="async">` : '';

// The page's timeline: one block per version, one row per note.
export function render(feed) {
  const groups = [];
  for (const e of ordered(feed)) {
    const last = groups.at(-1);
    if (last?.version === e.version) last.notes.push(e); else groups.push({ version: e.version, date: e.date, notes: [e] });
  }
  if (!groups.length) return '<p class="wn-state">No notes yet.</p>';
  return groups.map(g => `<section class="wn-rel" aria-label="Version ${esc(g.version)}">
<div class="wn-ver"><b>${esc(g.version)}</b><time datetime="${esc(g.date)}">${day(g.date)}</time></div><div class="wn-rail" aria-hidden="true"><i></i></div>
<ol class="wn-rows">${g.notes.map(n => {
    const pic = picture(n.picture, [n.title, n.sentence].filter(Boolean).join(". ").replace(/`/g, ""));
    return `<li class="wn-row" data-version="${esc(n.version)}"><div class="wn-thumb${pic ? '' : ' wn-none'}">${pic}</div><div>${n.title ? `<h3 class="wn-name">${esc(n.title)}</h3>` : ''}<p class="wn-line">${line(n.sentence)}</p></div></li>`;
  }).join('')}</ol></section>`).join('\n');
}

if (typeof document !== 'undefined') {
  const list = document.querySelector('#notes');
  let feed = null;
  const show = () => { list.innerHTML = render(feed); };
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
  load();
  if (location.hostname.endsWith('.github.io')) {
    const repo = `https://github.com/${location.hostname.split('.')[0]}/${location.pathname.split('/')[1]}`;
    for (const a of document.querySelectorAll('a[data-repo]')) a.href = a.dataset.repo ? `${repo}/${a.dataset.repo}` : repo;
  }
}
