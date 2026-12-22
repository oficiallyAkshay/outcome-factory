import test from 'node:test';
import assert from 'node:assert/strict';
import { chromePath } from '../scripts/chrome.mjs';

test('the factory never picks the Google Chrome app in /Applications', () => {
  const owner = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  assert.equal(chromePath({ PATH: '' }, { home: '/h', exists: p => p === owner }), null);
  assert.match(chromePath({ PATH: '' }, { home: '/h', exists: () => true }), /^\/h\/\.outcome-factory\/browser\/Google Chrome for Testing\.app/);
  assert.equal(chromePath({ CHROME: '/x' }), '/x');
});
