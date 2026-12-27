// The published site names its accent once: --of-amber in site/tokens.css. No other file holds the accent hex or an alias.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../site/', import.meta.url));
const walk = (d) => readdirSync(d).flatMap((n) => {
  const p = join(d, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const files = walk(root).filter((p) => /\.(css|js|mjs|html)$/.test(p));
const rel = (p) => p.slice(root.length);

test('the accent hex is written once, in site/tokens.css', () => {
  const tokens = readFileSync(join(root, 'tokens.css'), 'utf8');
  assert.equal(tokens.match(/#e0a458/gi).length, 1);
  assert.match(tokens, /--of-amber:\s*#e0a458/i);
  const hits = files.filter((p) => rel(p) !== 'tokens.css' && /#e0a458/i.test(readFileSync(p, 'utf8'))).map(rel);
  assert.deepEqual(hits, []);
});

test('no alias --amber, and --acc only points at --of-amber', () => {
  for (const p of files) {
    const s = readFileSync(p, 'utf8');
    assert.doesNotMatch(s, /--amber\b/, `${rel(p)} uses --amber`);
    for (const m of s.matchAll(/--acc:\s*([^;}]*)/g)) assert.equal(m[1].trim(), 'var(--of-amber)', rel(p));
  }
});
