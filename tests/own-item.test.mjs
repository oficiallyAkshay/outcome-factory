// The own item of a run on a live app, a pretended change and the design defaults. Pure: no browser, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decide, idFrom } from '../src/write-block.mjs';
import { OwnItems } from '../src/own-item.mjs';
import { designDefaults } from '../src/design-defaults.mjs';
import { needsOf } from '../src/needs.mjs';

const shop = {
  hosts: ['shop.example.com'],
  ownItem: { make: { method: 'POST', path: '/api/copy' }, idField: 'item.id', changes: [{ method: 'PATCH', path: '/api/items/{id}' }, { method: 'POST', path: '/api/items/{id}/save' }], remove: { method: 'DELETE', path: '/api/items/{id}' } },
  pretend: [{ method: 'POST', path: '/api/items/*/schedule', status: 200, body: '{"ok":true}' }],
};
const policyOf = own => ({ apps: { shop }, own: () => own });
const send = (method, path, own) => decide({ method, url: `https://shop.example.com${path}` }, policyOf(own));

test('the request that makes the item goes out once for each run', () => {
  assert.deepEqual([send('POST', '/api/copy', { made: false, id: null }).allow, send('POST', '/api/copy', { made: false, id: null }).own], [true, 'make']);
  assert.equal(send('POST', '/api/copy', { made: true, id: '42' }).allow, false);
});

test('a change to the run\'s own item goes out; the same change to another id is refused', () => {
  const own = { made: true, id: '42' };
  assert.equal(send('PATCH', '/api/items/42', own).allow, true);
  assert.equal(send('POST', '/api/items/42/save', own).allow, true);
  assert.equal(send('PATCH', '/api/items/43', own).allow, false);
  assert.equal(send('PATCH', '/api/items/4*', own).allow, false);
  assert.equal(send('DELETE', '/api/items/42', own).allow, false, 'a change the settings do not list as allowed stays refused');
  assert.equal(send('PATCH', '/api/items/42', { made: false, id: null }).allow, false, 'with no item made, no id is open');
});

test('a pretend change reaches no server and gets the answer of the settings', () => {
  const d = send('POST', '/api/items/9/schedule', { made: true, id: '42' });
  assert.equal(d.allow, false);
  assert.deepEqual(d.pretend, { status: 200, body: '{"ok":true}' });
});

test('the id is read from the named field of the answer, and only a plain id is kept', () => {
  assert.equal(idFrom('{"item":{"id":"abc-1"}}', 'item.id'), 'abc-1');
  assert.equal(idFrom({ id: 7 }, 'id'), '7');
  assert.equal(idFrom('{"id":"../x"}', 'id'), null);
  assert.equal(idFrom('{"id":"a*"}', 'id'), null);
  assert.equal(idFrom('not json', 'id'), null);
});

test('an item left by a dead run is removed at the next run, and only an item the engine made', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'own-item-'));
  try {
    const file = join(dir, 'own-items.json');
    const first = new OwnItems({ file });
    first.record({ runId: 'r1', app: 'shop', id: '42', address: 'https://shop.example.com/', remove: shop.ownItem.remove });
    first.record({ runId: 'r2', app: 'shop', id: '77', address: 'https://shop.example.com/', remove: shop.ownItem.remove });
    const later = new OwnItems({ file }); // the keeper started again after the dead run
    const sent = [];
    const r = await later.sweep(async e => { sent.push(`${e.method} ${e.path}`); return 200; }, { running: ['r2'] });
    assert.deepEqual(sent, ['DELETE /api/items/42']);
    assert.equal(r.removed, 1);
    assert.equal(new OwnItems({ file }).of('r2', 'shop').id, '77', 'the item of a run that still runs stays');
    const failed = await later.sweep(async () => 500, { only: ['r2'] });
    assert.equal(failed.removed, 0);
    assert.equal(failed.left, 1, 'a removal that failed is kept for the next time');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const apps = { docs: { designDefaults: { browser: true, ownerReview: 'no' } } };
test('a design audit of one line takes the app\'s defaults; the ticket\'s own line wins', () => {
  assert.deepEqual(designDefaults('Run a FULL design audit on docs', apps), { app: 'docs', browser: true, ownerReview: 'no' });
  assert.equal(designDefaults('Run a FULL design audit on docs\nOwner review: yes', apps).ownerReview, null);
  assert.equal(designDefaults('Run a FULL design audit on docs\n```browser\n{"apps":[]}\n```', apps).browser, false);
  assert.equal(designDefaults('Run a FULL design audit on other', apps), null);
});

test('that ticket goes to the machine with the signed-in browser when the settings say so', () => {
  const db = { kv: () => null, addEntry() {} };
  const remote = { has: { here: [] }, browserApps: apps };
  const t = { id: 'T-1', body: 'Run a FULL design audit on docs' };
  assert.deepEqual(needsOf(db, t, remote), ['signed-in-browser']);
  assert.deepEqual(needsOf(db, t, { has: {}, browserApps: {} }), []);
});
