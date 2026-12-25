// The bar's pure part: the numbers file in, an HTML string out. No page, no network, no clock (the date comes in).
// It shows floors (in the accent colour) and real numbers, each as a value over its label, hides a metric older than its stale_after_days at view time,
// and shows nothing for a file of an unknown schema major. Everything it prints is escaped.

import { checkVersion } from '../core/contract.js';
import { isFresh } from '../core/flip.js';
import { css } from './themes.js';

const ENTITY = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escape = (text) => String(text).replace(/[&<>"']/g, (c) => ENTITY[c]);

// options.theme: 'light', 'dark', 'custom' or none (follow the page's colour scheme); the markup is the same for all.
// options.showDate: print each metric's date; off unless asked for.
// A display of digits only gets thousands separators; a floor such as "< 50" or a label is left as it is.
const group = (display) => (/^\d{4,}$/.test(display) ? display.replace(/\B(?=(\d{3})+$)/g, ',') : display);

export function render(numbers, today, { theme, showDate = false } = {}) {
  if (!checkVersion(numbers?.version) || !numbers.metrics || typeof numbers.metrics !== 'object') return '';
  const items = Object.entries(numbers.metrics)
    .filter(([, m]) => m && typeof m.display === 'string' && !m.hidden && isFresh(m.as_of, m.stale_after_days, today))
    .map(([name, m]) => {
      const floor = m.kind !== 'label' && m.display.startsWith('< ');
      const date = showDate ? `<time datetime="${escape(m.as_of)}">${escape(m.as_of)}</time>` : '';
      return `<li${floor ? ' class="floor"' : ''}><strong>${escape(group(m.display))}</strong><span>${escape(m.label ?? name)}</span>${date}</li>`;
    });
  return items.length ? `<style>${css(theme)}</style><ul class="footfall">${items.join('')}</ul>` : '';
}
