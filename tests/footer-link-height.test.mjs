import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../site/scenes/foot3.css', import.meta.url), 'utf8');

test('footer links are at least 24 pixels high and have room between them', () => {
  const rule = css.match(/\.foot \.fcol a \{([^}]*)\}/)?.[1] ?? '';
  assert.match(rule, /min-height:\s*24px/);
  assert.match(rule, /display:\s*inline-flex/);
  assert.match(rule, /align-items:\s*center/);
  assert.match(css, /\.foot \.fcol \{[^}]*gap:\s*(?:[89]|\d{2,})px/);
});
