// KEY_SHAPES knows today's key formats, so the outbound screen and the leak scan stop each one. The samples are built at run time
// from parts, so this file holds no key-shaped string for the scan to stop on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEY_SHAPES } from '../src/screen.mjs';
import { leaksIn } from '../scripts/leak-scan.mjs';

const fill = (n, chars = 'aB3dE5gH7jK9mN1pQ2rS4tU6vW8xY0z') => Array.from({ length: n }, (_, i) => chars[i % chars.length]).join('');
const SAMPLES = {
  anthropic: ['sk', 'ant', 'api03', fill(40)].join('-'),
  openai: ['sk', 'proj', fill(40)].join('-'),
  stripe: ['sk', 'live', fill(24)].join('_'),
  'stripe restricted': ['rk', 'test', fill(24)].join('_'),
  'github fine-grained': ['github', 'pat', fill(22), fill(59)].join('_'),
  github: ['ghs', fill(36)].join('_'),
  npm: ['npm', fill(36)].join('_'),
  slack: ['xoxa', '2', fill(12), fill(24)].join('-'),
  aws: ['AKIA', fill(16, 'ABCDEFGHJKLMNPQR234567')].join(''),
  google: ['AIza', fill(35)].join(''),
};

test('each current key format matches KEY_SHAPES and fails the leak scan', () => {
  for (const [name, key] of Object.entries(SAMPLES)) {
    assert.ok(KEY_SHAPES.some(p => p.test(`token = "${key}"`)), `${name} key is not caught`);
    assert.ok(leaksIn(`token = "${key}"`, []).length, `${name} key passes the leak scan`);
  }
});

test('ordinary words and short ids do not look like keys', () => {
  for (const line of ['the task-runner skip list', 'npm install', 'rk_live is the prefix', 'AKIA alone', 'see github_pat docs'])
    assert.ok(!KEY_SHAPES.some(p => p.test(line)), line);
});
