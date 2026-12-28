// The numbers block: reads the shared totals of every factory and draws the floor's figures and lines.
// An unread number says "not enough data yet", never 0. The pure parts are exported and tested; the page part runs only in a browser.
export const NOT_YET = 'not enough data yet';

// One short form for a count: 860, 41.7k, 3.2m. Not a count (missing, negative, not a number) gives null.
export function short(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
  const v = Math.floor(n);
  if (v < 1000) return String(v);
  const unit = (x, d) => String(Math.floor(x * 10 ** d) / 10 ** d).replace(/\.0$/, '');
  if (v < 1e6) { const k = v / 1000; if (k < 100) return unit(k, 1) + 'k'; if (v < 999500) return Math.floor(k) + 'k'; }
  return v < 1e6 ? '1m' : unit(v / 1e6, 1) + 'm';
}

// The figures the block shows, from the product file. A field that is not a whole count is null.
export function figures(file) {
  const src = file && file.status === 'ok' ? file : {};
  const u = src.usage || {}, a = src.adoption || {}, im = src.impact || {};
  const c = (x) => (Number.isInteger(x) && x >= 0 ? x : null);
  const total = c(u.runs_total), failed = c(u.runs_failed);
  return {
    tickets_done: c(im.tickets_done), tickets_open: c(u.tickets_open), outcomes_open: c(u.outcomes_open),
    outcomes_done: c(im.outcomes_done), pull_requests: c(u.pull_requests),
    installs: c(src.installs_sending), users: c(a.unique_users),
    fail_rate: total && failed !== null ? Math.min(failed / total, 1) : null,
  };
}

export function percent(r) {
  if (r === null) return null;
  const p = Math.round(r * 100);
  return p === 0 && r > 0 ? '<1%' : p + '%';
}

export function show(f) { // text for each key, null when unread
  const t = {};
  for (const k of Object.keys(f)) t[k] = k === 'fail_rate' ? percent(f[k]) : short(f[k]);
  return t;
}

function page(doc, fetchFn) {
  const sec = doc.getElementById('numbers');
  if (!sec) return;
  const root = doc.documentElement, reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const floor = sec.querySelector('.nb-floor'), svg = sec.querySelector('.nb-wires'), fail = sec.querySelector('.nb-fail');
  let f = figures(null), seen = false;
  const NS = 'http://www.w3.org/2000/svg';
  const add = (host, tag, cls) => { const e = doc.createElement(tag); if (cls) e.className = cls; host.appendChild(e); return e; };
  const s = (tag, at) => { const e = doc.createElementNS(NS, tag); for (const k in at) e.setAttribute(k, at[k]); svg.appendChild(e); return e; };

  function fill() {
    const t = show(f);
    sec.querySelectorAll('[data-k]').forEach((el) => {
      el.textContent = t[el.dataset.k] ?? NOT_YET;
      el.classList.toggle('nb-un', t[el.dataset.k] == null);
    });
    sec.querySelectorAll('.nb-amb').forEach((h) => {
      h.replaceChildren();
      const n = f[h.dataset.of];
      for (let i = 0, m = n ? Math.min(Math.ceil(n / 100), 400) : 0; i < m; i++) add(h, 'i');
    });
    if (f.fail_rate === null) fail.style.display = 'none'; else fail.style.display = '';
    root.dataset.state = Object.values(f).some((v) => v !== null) ? 'ready' : 'empty';
  }

  function draw(moving) {
    if (!floor.offsetWidth) return;
    svg.replaceChildren();
    const F = floor.getBoundingClientRect(), empty = root.dataset.state === 'empty';
    const box = (q) => { const r = floor.querySelector(q).getBoundingClientRect(); return { l: r.left - F.left - 1, r: r.right - F.left - 1, t: r.top - F.top - 1, b: r.bottom - F.top - 1, x: (r.left + r.right) / 2 - F.left - 1, y: (r.top + r.bottom) / 2 - F.top - 1 }; };
    const t = box('.nb-t'), p = box('.nb-p'), o = box('.nb-o'), down = Math.abs(t.x - p.x) < 2;
    const k = down ? 1 : 2; // px of line per thousand; a line is as thick as the count leaving its start
    const link = (a, b) => {
      if (down) return 'M' + a.x + ' ' + a.b + 'L' + b.x + ' ' + b.t;
      const m = (a.r + b.l) / 2; return 'M' + a.r + ' ' + a.y + 'C' + m + ' ' + a.y + ' ' + m + ' ' + b.y + ' ' + b.l + ' ' + b.y;
    };
    const width = (n) => Math.max(2, Math.min((n / 1000) * k, 56)); // a long total stays inside the floor
    function line(d, n, col, dots, dot, dur) {
      const unread = n === null;
      s('path', empty || unread ? { d, fill: 'none', stroke: 'rgba(242,239,233,.22)', 'stroke-width': 1, 'stroke-dasharray': '4 5' } : { d, fill: 'none', stroke: col, 'stroke-width': width(n) });
      if (empty || unread) return;
      const w = width(n);
      for (let j = 0; j < dots; j++) {
        const sq = s('rect', { x: -4, y: -4, width: 8, height: 8, rx: 2, fill: dot });
        const dy = down ? 0 : (j % 2 ? 1 : -1) * w * .18, dx = down ? (j % 2 ? 1 : -1) * w * .18 : 0;
        if (moving) {
          sq.setAttribute('x', -4 + dx); sq.setAttribute('y', -4 + dy); sq.setAttribute('opacity', 0);
          const m = doc.createElementNS(NS, 'animateMotion'), v = doc.createElementNS(NS, 'set');
          const begin = (svg.getCurrentTime() + j * dur / dots) + 's';
          m.setAttribute('path', d); m.setAttribute('dur', dur + 's'); m.setAttribute('begin', begin); m.setAttribute('repeatCount', 'indefinite');
          v.setAttribute('attributeName', 'opacity'); v.setAttribute('to', '1'); v.setAttribute('begin', begin);
          sq.appendChild(m); sq.appendChild(v);
        } else {
          const path = svg.firstChild.cloneNode(); path.setAttribute('d', d);
          const at = path.getPointAtLength(path.getTotalLength() * (j + .5) / dots);
          sq.setAttribute('x', at.x - 4 + dx); sq.setAttribute('y', at.y - 4 + dy);
        }
      }
    }
    line(link(t, p), f.tickets_done, 'rgba(242,239,233,.11)', 8, 'rgba(242,239,233,.75)', 3.2);
    line(link(p, o), f.pull_requests, 'rgba(143,208,142,.24)', 6, 'var(--of-c-8fd08e)', 3.2);
    if (empty) return;
    if (f.tickets_open !== null) {
      const q = box('.nb-queue');
      s('path', { d: down ? 'M' + t.x + ' ' + (q.b + 8) + 'L' + t.x + ' ' + t.t : link({ r: q.r + 6, y: t.y }, t), fill: 'none', stroke: 'rgba(224,164,88,.45)', 'stroke-width': width(f.tickets_open) });
    }
    if (f.fail_rate === null || f.tickets_done === null) return;
    // the runs that fail: that share of the line they leave, back to the start of the work
    const w = Math.max(1.5, width(f.tickets_done) * f.fail_rate);
    let loop;
    if (down) {
      const y = t.b + 56, x = t.x + width(f.tickets_done) / 2 - 1;
      loop = 'M' + x + ' ' + y + 'C' + (t.r + 40) + ' ' + y + ' ' + (t.r + 40) + ' ' + t.y + ' ' + t.r + ' ' + t.y;
      fail.style.left = (x + 14) + 'px'; fail.style.top = (y + 4) + 'px'; fail.style.width = 'auto';
    } else {
      const mx = (t.r + p.l) / 2, edge = t.y + width(f.tickets_done) / 2 - 1, low = t.b + 56;
      loop = 'M' + mx + ' ' + edge + 'C' + (mx + 16) + ' ' + low + ' ' + t.x + ' ' + (low + 12) + ' ' + t.x + ' ' + t.b;
      fail.style.left = (t.x - 4) + 'px'; fail.style.top = (low + 8) + 'px';
    }
    s('path', { d: loop, fill: 'none', stroke: 'var(--of-c-d0644f)', 'stroke-width': w, 'stroke-linecap': 'round' });
    const tip = down ? 'M' + (t.r + 8) + ' ' + (t.y - 5) + 'L' + t.r + ' ' + t.y + 'L' + (t.r + 8) + ' ' + (t.y + 5) : 'M' + (t.x - 5) + ' ' + (t.b + 8) + 'L' + t.x + ' ' + t.b + 'L' + (t.x + 5) + ' ' + (t.b + 8);
    s('path', { d: tip, fill: 'none', stroke: 'var(--of-c-d0644f)', 'stroke-width': 2 });
  }

  const paint = () => draw(seen && !reduce && root.dataset.state !== 'empty');
  function play() { seen = true; paint(); }
  fill(); paint();
  if (!('IntersectionObserver' in window)) play();
  else new IntersectionObserver((es, io) => { if (es.some((e) => e.isIntersecting)) { io.disconnect(); play(); } }, { rootMargin: '0px 0px -35% 0px' }).observe(sec.querySelector('.nb-small'));
  let tm; addEventListener('resize', () => { clearTimeout(tm); tm = setTimeout(paint, 150); });
  if (doc.fonts) doc.fonts.ready.then(paint);

  fetchFn(sec.dataset.source, { cache: 'no-cache' })
    .then((r) => (r.ok ? r.json() : null)).catch(() => null)
    .then((file) => { f = figures(file); fill(); paint(); });
}

if (typeof document !== 'undefined') page(document, fetch);
