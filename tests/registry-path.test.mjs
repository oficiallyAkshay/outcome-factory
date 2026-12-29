// A package name goes into the path of a registry address: every slash in it is encoded, so a name cannot add path parts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { npmReader } from '../src/impact.mjs';
import { npmRead } from '../adapters/npm.mjs';

test('the impact reader encodes every slash of a package name', async () => {
  const urls = [];
  await npmReader(async url => { urls.push(url); return { ok: true, json: async () => ({ version: '1.0.0' }) }; })({ ref: 'a/b/../c', metric: 'version' });
  assert.equal(urls[0], 'https://registry.npmjs.org/a%2fb%2f..%2fc/latest');
});

test('the registry reader encodes every slash of a package name', async () => {
  const urls = [];
  await npmRead({ fetchFn: async url => { urls.push(url); return { ok: true, status: 200, json: async () => ({ versions: {}, time: {} }) }; } }).registry('a/b/../c').catch(() => {});
  assert.equal(urls[0], 'https://registry.npmjs.org/a%2Fb%2F..%2Fc');
});
