// v3: the demo starts small, cut off by the bottom of the hero, and grows to full width as you scroll.
(() => {
  const d = document.querySelector('.v3demo'); if (!d) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const ease = (t) => 1 - Math.pow(1 - t, 3);
  const start = (d.getBoundingClientRect().top + scrollY) / innerHeight;
  const draw = () => {
    const top = d.getBoundingClientRect().top / innerHeight;       // 0.76 at load, 0 when it reaches the top
    const t = ease(Math.min(1, Math.max(0, (start - top) / (start - 0.08))));
    const win = d.querySelector('.win') || d; const s0 = Math.min(1, Math.min(1240, innerWidth - 32) / (win.offsetWidth || innerWidth));
    d.style.transform = `scale(${s0 + (1 - s0) * t})`;
    d.style.setProperty('--v3r', (22 * (1 - t)) + 'px');
  };
  addEventListener('scroll', () => requestAnimationFrame(draw), { passive: true });
  addEventListener('resize', draw); draw();
})();
