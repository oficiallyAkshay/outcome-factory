import { test } from 'node:test';
import assert from 'node:assert/strict';
import { render } from '../site/footfall/widget/render.js';

const metric = (display) => ({ display, as_of: '2026-12-20', stale_after_days: 30, label: 'clones' });
const show = (display) => {
  const html = render({ version: '1.0', metrics: { clones: metric(display) } }, '2026-12-25');
  return html.match(/<strong>(.*?)<\/strong>/)?.[1];
};

test('a count of four or more digits shows with thousands separators', () => {
  assert.equal(show('32854'), '32,854');
  assert.equal(show('1234567'), '1,234,567');
});

test('short counts and floors stay as they are', () => {
  assert.equal(show('999'), '999');
  assert.equal(show('< 50'), '&lt; 50');
});
