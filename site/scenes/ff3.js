// Draws Footfall's own footer (its unmodified widget code) into every [data-footfall] on the page.
import { footer } from '../footfall/widget/footer.js';
const today = new Date().toISOString().slice(0, 10);
const onPages = location.hostname.endsWith('.github.io');
const repo = onPages ? `${location.hostname.split('.')[0]}/${location.pathname.split('/')[1]}` : undefined;
const els = [...document.querySelectorAll('[data-footfall]')];
const draw = (n) => els.forEach((el) => { el.innerHTML = footer(n, today, { name: el.dataset.name, repo: el.dataset.repo || repo, credit: el.dataset.credit !== 'off' }); });
fetch('numbers.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).then(draw).catch(() => draw(null));
