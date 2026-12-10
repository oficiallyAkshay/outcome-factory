// Scroll story engine. Chapters register with SX.add({ id, len, mount(layer), render(p), caption(p) }).
// len is the chapter's length in viewport heights. render(p) must be a pure function of p (0..1):
// no timers, no state carried between calls, so scrolling back and forth always shows the same frame.
(() => {
  const SX = window.SX = { chapters: [] };
  if (new URLSearchParams(location.search).has('p')) document.documentElement.classList.add('sx-forced');
  SX.clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
  SX.seg = (p, a, b) => SX.clamp((p - a) / (b - a));           // 0..1 progress of p inside [a,b]
  SX.lerp = (a, b, t) => a + (b - a) * t;
  SX.ease = (t) => t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; // in-out cubic
  SX.mix = (p, a, b, from, to) => SX.lerp(from, to, SX.ease(SX.seg(p, a, b)));
  SX.add = (ch) => { SX.chapters.push(ch); };

  const start = () => {
    const sec = document.querySelector('.sx'); if (!sec) return;
    const stage = sec.querySelector('.sx-stage'), fit = sec.querySelector('.sx-fit');
    const cap = sec.querySelector('.sx-cap'), bar = sec.querySelector('.sx-prog i');
    const only = new URLSearchParams(location.search).get('only');
    if (only) SX.chapters = SX.chapters.filter((c) => c.id === only);
    const order = (window.SX_ORDER || []);
    SX.chapters.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    const total = SX.chapters.reduce((n, c) => n + c.len, 0);
    for (const c of SX.chapters) {
      c.layer = document.createElement('div'); c.layer.className = 'sx-layer sx-' + c.id;
      stage.append(c.layer); c.mount(c.layer);
    }
    const q = new URLSearchParams(location.search);
    const forced = q.has('p') ? parseFloat(q.get('p')) : null; // test aid: ?p=0.4 shows that frame alone
    if (forced !== null) { document.documentElement.classList.add('sx-forced'); sec.style.height = '100vh'; }
    else sec.style.height = (total + 1) * 100 + 'vh';
    const size = () => {
      const k = Math.min(fit.clientWidth / 1280, fit.clientHeight / 720, 1.5);
      stage.style.transform = `scale(${k}) translate(-50%, -50%)`;
    };
    let capText = null, capTimer = 0, last = -1;
    const setCap = (t) => {
      if (t === capText) return; capText = t; cap.classList.add('swap'); clearTimeout(capTimer);
      capTimer = setTimeout(() => { cap.textContent = t || ''; cap.classList.remove('swap'); }, 200);
    };
    const draw = () => {
      const max = sec.offsetHeight - innerHeight;
      const g = forced !== null ? forced : SX.clamp((scrollY - sec.offsetTop) / max);
      if (g === last) return; last = g; bar.style.width = g * 100 + '%';
      let at = g * total, shown = false;
      for (const c of SX.chapters) {
        const p = SX.clamp(at / c.len); const on = !shown && (at < c.len || c === SX.chapters[SX.chapters.length - 1]);
        c.layer.style.visibility = on ? 'visible' : 'hidden';
        if (on) { c.render(p); setCap(c.caption ? c.caption(p) : ''); shown = true; }
        at -= c.len;
      }
    };
    size(); addEventListener('resize', () => { size(); last = -1; draw(); });
    addEventListener('scroll', () => requestAnimationFrame(draw), { passive: true });
    draw();
  };
  if (document.readyState === 'complete') start(); else addEventListener('load', start);
})();
