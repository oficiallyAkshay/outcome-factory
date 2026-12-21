import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// A file path built from import.meta.url with .pathname keeps %20 for a space, so the code breaks in a
// folder whose path has a space. fileURLToPath decodes it. URL parsing of request addresses stays allowed.
const root = fileURLToPath(new URL('..', import.meta.url));
const META = 'import' + '.meta.url';
const bad = new RegExp(`${META.replace(/\./g, '\\.')}\\s*\\)\\s*\\.pathname`);

const offenders = text => text.split('\n').flatMap((line, i) => bad.test(line) ? [i + 1] : []);

const walk = dir => readdirSync(dir).flatMap(name => {
  if (name === 'node_modules' || name.startsWith('.')) return [];
  const p = join(dir, name);
  return statSync(p).isDirectory() ? walk(p) : /\.(mjs|cjs|js)$/.test(name) ? [p] : [];
});

test('no test, script or engine file builds a file path from import.meta.url with .pathname', () => {
  const found = ['tests', 'scripts', 'src', 'bin', 'adapters']
    .flatMap(d => { try { return walk(join(root, d)); } catch { return []; } })
    .flatMap(f => offenders(readFileSync(f, 'utf8')).map(n => `${relative(root, f)}:${n}`));
  assert.deepEqual(found, [], 'use fileURLToPath(new URL(..., import.meta.url)) instead of .pathname');
});

test('the guard catches a .pathname path and lets request URL parsing through', () => {
  assert.deepEqual(offenders(`const bin = new URL('../bin/of.mjs', ${META}).pathname;`), [1]);
  assert.deepEqual(offenders(`x\nconst here = new URL(${META}).pathname;`), [2]);
  assert.deepEqual(offenders(`const bin = fileURLToPath(new URL('../bin/of.mjs', ${META}));`), []);
  assert.deepEqual(offenders("const u = new URL(url), path = u.pathname.replace(/^\\/rest/, '');"), []);
});
