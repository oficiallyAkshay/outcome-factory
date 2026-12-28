// The bar's themes: the style block the pure render function prints before the list. The markup never changes with the theme;
// only the token values do. Every theme reads the owner's four custom properties first (--footfall-surface, --footfall-ink,
// --footfall-accent, --footfall-line) and falls back to its own colour, so the owner's value wins in any theme and needs no script.
// Delete this file and render.js falls back to no style at all.

import { colour as c } from '../../tokens.mjs';

const LIGHT = { surface: c('ffffff'), ink: c('1a1a1a'), accent: c('b45309'), line: c('e2e2e2') };
const DARK = { surface: c('141414'), ink: c('f2f2f2'), accent: c('fbbf24'), line: c('2e2e2e') };
// Custom: until the owner sets a property, the bar takes the page's own text colour and a faint line.
const CUSTOM = { surface: 'transparent', ink: 'inherit', accent: 'inherit', line: '#8885' };

const tokens = (palette) => Object.entries(palette).map(([name, value]) => `--ff-${name}:var(--footfall-${name},${value})`).join(';');

const BASE = [
  '.footfall{display:flex;flex-wrap:wrap;margin:0;padding:0;list-style:none;border:1px solid var(--ff-line);border-radius:8px;overflow:hidden;font:14px/1.3 system-ui,sans-serif;color:var(--ff-ink);background:var(--ff-surface)}',
  '.footfall li{flex:1 1 7rem;display:flex;flex-direction:column;gap:2px;padding:12px 16px;border-left:1px solid var(--ff-line)}',
  '.footfall li:first-child{border-left:0}',
  '.footfall strong{font-size:1.5rem;font-weight:600}',
  '.footfall span,.footfall time{font-size:.75rem;opacity:.7}',
  '.footfall .floor strong{color:var(--ff-accent)}',
].join('');

// theme: 'light', 'dark', 'custom', or anything else: follow the page's colour scheme.
export function css(theme) {
  const root = (palette) => `.footfall{${tokens(palette)}}`;
  if (theme === 'dark') return root(DARK) + BASE;
  if (theme === 'light') return root(LIGHT) + BASE;
  if (theme === 'custom') return root(CUSTOM) + BASE;
  return `${root(LIGHT)}@media (prefers-color-scheme:dark){${root(DARK)}}${BASE}`;
}
