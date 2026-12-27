import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LOOPBACK_HOST, PROXY_HEADER } from '../src/front.mjs';

test('the loopback and proxy rules are defined once, in front.mjs', () => {
  const api = readFileSync(new URL('../src/api.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(api, /const (PROXY_HEADER|LOOPBACK_HOST)\b/);
  assert.match(api, /import \{[^}]*PROXY_HEADER[^}]*\} from '\.\/front\.mjs'/);
  assert.ok(LOOPBACK_HOST.test('localhost:8080') && !LOOPBACK_HOST.test('example.com'));
  assert.ok(PROXY_HEADER.test('x-forwarded-for') && !PROXY_HEADER.test('host'));
});
