// The footer shape's pure part: the numbers file (or null when it could not be read) in, an HTML string out.
// The approved family footer: the product name, Clones all-time, Views, Forks, a star button and a small "Powered by Footfall" credit.
// Each field shows its metric's display while it is fresh (the bar's rule), else its fixed floor, so the footer is never empty.
// Colours and type come from the page through --k-ink, --k-mute, --k-line, --k-panel and --k-font. Everything it prints is escaped.

import { checkVersion } from '../core/contract.js';
import { isFresh } from '../core/flip.js';
import { escape } from './render.js';

export const FLOORS = Object.freeze({ clones: '< 50', views: '< 50', forks: '< 3', stars: '< 50' });
// Clones is the all-time Clonometer count; github.clones is a 14-day count and is never used here.
const SOURCES = { clones: 'clonometer.clones_total', views: 'github.page_views', forks: 'github.forks', stars: 'github.stars' };
// The credit link's address is built from the page's own host, so this copy names no account.
const SITE = typeof location !== 'undefined' && location.hostname.endsWith('.github.io') ? `https://${location.hostname}/footfall/` : '';

const STAR = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5l1.9 4 4.4.5-3.3 3 .9 4.4L8 11.2l-3.9 2.2.9-4.4-3.3-3 4.4-.5z" fill="currentColor"/></svg>';
const GH = '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8"/></svg>';
const WORDMARK = '<svg class="k-wm" viewBox="0 -1661 7536 1703" role="img" aria-label="Footfall"><path fill="currentColor" d="M84 -1619H797V-1295H505V-988H765V-680H505V0H84Z M1879 -671Q1879 -427 1867.5 -325.5Q1856 -224 1795.5 -140.0Q1735 -56 1632.0 -11.0Q1529 34 1392 34Q1262 34 1158.5 -8.5Q1055 -51 992.0 -136.0Q929 -221 917.0 -321.0Q905 -421 905 -671V-948Q905 -1192 916.5 -1293.5Q928 -1395 988.5 -1479.0Q1049 -1563 1152.0 -1608.0Q1255 -1653 1392 -1653Q1522 -1653 1625.5 -1610.5Q1729 -1568 1792.0 -1483.0Q1855 -1398 1867.0 -1298.0Q1879 -1198 1879 -948ZM1458 -1203Q1458 -1316 1445.5 -1347.5Q1433 -1379 1394 -1379Q1361 -1379 1343.5 -1353.5Q1326 -1328 1326 -1203V-447Q1326 -306 1337.5 -273.0Q1349 -240 1391 -240Q1434 -240 1446.0 -278.0Q1458 -316 1458 -459Z M3016 -671Q3016 -427 3004.5 -325.5Q2993 -224 2932.5 -140.0Q2872 -56 2769.0 -11.0Q2666 34 2529 34Q2399 34 2295.5 -8.5Q2192 -51 2129.0 -136.0Q2066 -221 2054.0 -321.0Q2042 -421 2042 -671V-948Q2042 -1192 2053.5 -1293.5Q2065 -1395 2125.5 -1479.0Q2186 -1563 2289.0 -1608.0Q2392 -1653 2529 -1653Q2659 -1653 2762.5 -1610.5Q2866 -1568 2929.0 -1483.0Q2992 -1398 3004.0 -1298.0Q3016 -1198 3016 -948ZM2595 -1203Q2595 -1316 2582.5 -1347.5Q2570 -1379 2531 -1379Q2498 -1379 2480.5 -1353.5Q2463 -1328 2463 -1203V-447Q2463 -306 2474.5 -273.0Q2486 -240 2528 -240Q2571 -240 2583.0 -278.0Q2595 -316 2595 -459Z M4039 -1619V-1295H3789V0H3368V-1295H3119V-1619Z M4153 -1619H4866V-1295H4574V-988H4834V-680H4574V0H4153Z M5713 -1619 5954 0H5523L5502 -291H5351L5326 0H4890L5104 -1619ZM5490 -578Q5458 -853 5426 -1257Q5362 -793 5346 -578Z M6465 -1619V-324H6721V0H6044V-1619Z M7262 -1619V-324H7518V0H6841V-1619Z"/></svg>';

// The footer part of the approved family.css, scoped to .footfall-footer and printed with the markup, so a page loads no stylesheet.
const CSS = [
  '.footfall-footer{--k-ink:currentColor;--k-mute:color-mix(in srgb,currentColor 62%,transparent);--k-line:color-mix(in srgb,currentColor 16%,transparent);--k-panel:transparent;--k-font:inherit;',
  'display:flex;align-items:center;gap:40px;padding:18px 0;color:var(--k-ink);font:400 13px/1.45 var(--k-font);-webkit-font-smoothing:antialiased}',
  '.footfall-footer *{box-sizing:border-box}',
  '.footfall-footer a{color:inherit;text-decoration:none}',
  '.footfall-footer a:focus-visible{outline:2px solid currentColor;outline-offset:2px;border-radius:4px}',
  '.footfall-footer svg{width:14px;height:14px;flex:none}',
  '.footfall-footer .k-who{display:flex;flex-direction:column;gap:2px;min-width:150px}',
  '.footfall-footer .k-n{font-size:14px;font-weight:500;color:var(--k-ink)}',
  '.footfall-footer .k-l{font-size:12px;color:var(--k-mute)}',
  '.footfall-footer .k-nums{display:flex;gap:32px;margin:0;flex:1}',
  '.footfall-footer .k-nums div{display:flex;flex-direction:column-reverse}',
  '.footfall-footer dt{font-size:12px;color:var(--k-mute)}',
  '.footfall-footer dd{margin:0;font-size:14px;font-weight:500;font-variant-numeric:tabular-nums}',
  '.footfall-footer .k-end{display:flex;flex-direction:column;align-items:flex-end;gap:8px}',
  '.footfall-footer .k-star{display:inline-flex;align-items:stretch;height:32px;border:1px solid var(--k-line);border-radius:8px;background:var(--k-panel);font-size:13px;font-weight:500;overflow:hidden;white-space:nowrap}',
  '.footfall-footer .k-star>svg{align-self:center;margin-left:11px}',
  '.footfall-footer .k-star span{display:flex;align-items:center;padding:0 10px 0 7px}',
  '.footfall-footer .k-star em{display:flex;align-items:center;gap:4px;padding:0 10px;border-left:1px solid var(--k-line);font-style:normal;font-weight:400;color:var(--k-mute);font-variant-numeric:tabular-nums}',
  '.footfall-footer .k-star em svg{width:11px;height:11px}',
  '.footfall-footer .k-pow{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--k-mute);opacity:.75;transition:opacity .2s;white-space:nowrap}',
  '.footfall-footer .k-pow:hover{opacity:1}',
  '.footfall-footer .k-pow svg.k-wm{width:auto;height:8px}',
  '@media (prefers-reduced-motion:reduce){.footfall-footer .k-pow{transition:none}}',
  '@media (max-width:760px){.footfall-footer{flex-direction:column;align-items:flex-start;gap:16px}.footfall-footer .k-nums{gap:28px}.footfall-footer .k-end{align-items:flex-start}}',
].join('');

// options.name: the product name. options.repo: owner/name, the star button's GitHub link (none: no link).
// options.credit: false drops the "Powered by Footfall" link; it shows by default.
export function footer(numbers, today, { name = '', repo, credit = true } = {}) {
  const metrics = checkVersion(numbers?.version) && numbers.metrics && typeof numbers.metrics === 'object' ? numbers.metrics : {};
  const n = {};
  for (const [field, metric] of Object.entries(SOURCES)) {
    const m = metrics[metric];
    n[field] = escape(m && typeof m.display === 'string' && isFresh(m.as_of, m.stale_after_days, today) ? m.display : FLOORS[field]);
  }
  const num = (word, value) => `<div><dt>${word}</dt><dd>${value}</dd></div>`;
  const href = repo ? ` href="https://github.com/${escape(repo)}"` : '';
  const pow = credit ? `<a class="k-pow"${SITE ? ` href="${SITE}"` : ''}>Powered by ${WORDMARK}</a>` : '';
  return `<style>${CSS}</style><div class="footfall-footer">` +
    `<div class="k-who"><span class="k-n">${escape(name)}</span><span class="k-l">Free and open source</span></div>` +
    `<dl class="k-nums">${num('Clones', n.clones)}${num('Views', n.views)}${num('Forks', n.forks)}</dl>` +
    `<div class="k-end"><a class="k-star"${href}>${GH}<span>Star on GitHub</span><em>${STAR}${n.stars}</em></a>${pow}</div></div>`;
}
