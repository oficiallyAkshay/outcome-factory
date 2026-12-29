// The relay passes a tab id from the request path into a request to the real browser: only a plain tab id may go through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startRelay } from '../src/tab-relay.mjs';

test('a tab id with path or query marks never reaches the browser, even when the registry says the tab is the run\'s', async () => {
  const asked = [];
  const registry = { running: () => true, mine: () => true, learn() {} };
  const relay = await startRelay({
    registry, keys: new Map([['k1', 'run1']]), browser: { http: 'http://127.0.0.1:1', ws: 'ws://127.0.0.1:1/devtools/browser/x' },
    listTargets: async () => [], createTab: async () => ({ id: 'A' }), closeTab: async id => { asked.push(`close ${id}`); },
    fetchImpl: async url => { asked.push(String(url)); return { ok: true, json: async () => ({}) }; },
  });
  try {
    const base = `http://127.0.0.1:${relay.port}/k1`;
    for (const bad of ['..%2F..%2Fjson%2Fclose%2FB', 'A%3Fx%3D1', 'A%2FB', 'A%00']) {
      const r = await fetch(`${base}/json/activate/${bad}`);
      assert.equal(r.status, 404, bad);
      const c = await fetch(`${base}/json/close/${bad}`);
      assert.equal(c.status, 404, bad);
    }
    assert.deepEqual(asked, [], 'nothing was asked of the browser');
    const ok = await fetch(`${base}/json/activate/AB12-cd`);
    assert.equal(ok.status, 200);
    assert.deepEqual(asked, ['http://127.0.0.1:1/json/activate/AB12-cd']);
  } finally { await relay.close(); }
});
