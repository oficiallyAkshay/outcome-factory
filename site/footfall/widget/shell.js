// The widget's page shell. Put <div data-footfall data-repo="owner/name"></div> on a page and load this file as a module.
// Its one address is configurable: data-address (a full address), or data-repo with an optional data-branch (default footfall)
// which gives the raw file on the store branch. It only reads: nothing is sent and no visitor is tracked.
// The pure parts are render.js (the strip) and footer.js (the footer); this file is exempt from the changed-line rule and is load-tested with a stub document.

import { render } from './render.js';
import { footer } from './footer.js';

// Also: data-theme (light, dark or custom; none follows the page's colour scheme) and data-show-date (any value prints the dates).
// data-shape="footer" draws the footer instead, with data-name (the product name) and data-credit="off" (no credit link);
// the footer draws its fixed floors when the file cannot be read, where the strip shows nothing.
export async function mount(doc, fetchFn, today) {
  const el = doc.querySelector('[data-footfall]');
  if (!el) return;
  const { address, repo, branch = 'footfall', theme, showDate, shape, name, credit } = el.dataset;
  const url = address ?? `https://raw.githubusercontent.com/${repo}/${branch}/footfall.numbers.json`;
  const draw = shape === 'footer'
    ? (numbers) => footer(numbers, today, { name, repo, credit: credit !== 'off' })
    : (numbers) => (numbers ? render(numbers, today, { theme, showDate: showDate !== undefined }) : '');
  try {
    const res = await fetchFn(url);
    el.innerHTML = draw(res.ok ? await res.json() : null);
  } catch {
    el.innerHTML = draw(null);
  }
}

if (typeof document !== 'undefined') mount(document, fetch, new Date().toISOString().slice(0, 10));
