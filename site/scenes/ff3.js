// Draws Footfall's own footer (its unmodified widget code) into every [data-footfall] on the page.
// Only measured numbers show: a figure whose source was not read is left out, and with no numbers at all the bar stays hidden.
import { footer, FLOORS } from '../footfall/widget/footer.js';
const today = new Date().toISOString().slice(0, 10);
const onPages = location.hostname.endsWith('.github.io');
const repo = onPages ? `${location.hostname.split('.')[0]}/${location.pathname.split('/')[1]}` : undefined;
const els = [...document.querySelectorAll('[data-footfall]')];
const WORDS = { clones: 'Clones', views: 'Views', forks: 'Forks' };
const hide = () => els.forEach((el) => { el.hidden = true; });
const draw = (n) => els.forEach((el) => {
  el.innerHTML = footer(n, today, { name: el.dataset.name, repo: el.dataset.repo || repo, credit: el.dataset.credit !== 'off' });
  for (const [k, word] of Object.entries(WORDS)) {
    const cell = [...el.querySelectorAll('.k-nums > div')].find((d) => d.querySelector('dt')?.textContent === word);
    if (cell && cell.querySelector('dd')?.textContent === FLOORS[k]) cell.remove();
  }
  const star = el.querySelector('.k-star em');
  if (star && star.textContent.trim() === FLOORS.stars) star.remove();
});
fetch('numbers.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).then((n) => (n ? draw(n) : hide())).catch(hide);
