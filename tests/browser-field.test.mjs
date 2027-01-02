// The `browser` block of a ticket's text: read, checked against the settings' apps and written. Every case is pure: no browser starts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addApp, askedApp, readBrowser, browserFaults, browserBlock, withBrowser, REPO_APP, repoApp } from '../src/browser-field.mjs';

const apps = { shop: { address: 'https://shop.example.com', repo: 'alpha' }, wiki: { address: 'http://127.0.0.1:8080' } };
const fence = (json, ticks = '```') => `Intro\n\n${ticks}browser\n${json}\n${ticks}\n\nTail`;

test('a text with no block has none; a block is read with its line', () => {
  assert.deepEqual(readBrowser('Open the page signed in.'), { found: false });
  const r = readBrowser(fence('{ "apps": ["repo"], "changes": [{ "app": "repo", "method": "POST", "path": "/api/verdict", "times": 3 }] }'));
  assert.equal(r.found, true);
  assert.equal(r.line, 3);
  assert.deepEqual(r.value.apps, ['repo']);
  assert.equal(readBrowser(fence('{ "apps": [] }', '````')).found, true, 'a longer fence reads too');
});

test('a block that is not valid JSON is a fault that names its line, never a guess', () => {
  const r = readBrowser(fence('{ "apps": ['));
  assert.equal(r.found, true);
  assert.match(r.fault, /line 4/);
  assert.equal(r.value, undefined);
  assert.match(readBrowser(`${fence('{}')}\n${fence('{}')}`).fault, /one browser block/);
});

test('names and changes are checked against the settings, and the fault lists the known names', () => {
  const ok = { apps: ['repo', 'shop'], changes: [{ app: 'shop', method: 'post', path: '/x' }] };
  assert.deepEqual(browserFaults(ok, Object.keys(apps)), []);
  assert.match(browserFaults({ apps: ['moon'] }, Object.keys(apps))[0], /moon.*[Kk]nown names: repo, shop, wiki/);
  assert.match(browserFaults({ apps: ['shop'], changes: [{ app: 'wiki', method: 'POST', path: '/x' }] }, Object.keys(apps))[0], /not in apps/);
  assert.match(browserFaults({ apps: ['shop'], changes: [{ app: 'shop', path: '/x' }] }, Object.keys(apps))[0], /method/);
  assert.match(browserFaults({ apps: ['shop'], changes: [{ app: 'shop', method: 'POST' }] }, Object.keys(apps))[0], /path/);
  assert.match(browserFaults({ apps: ['shop'], changes: [{ app: 'shop', method: 'POST', path: '/x', times: 0 }] }, Object.keys(apps))[0], /times/);
  assert.match(browserFaults({ apps: 'shop' }, [])[0], /apps/);
  assert.deepEqual(browserFaults({ apps: [REPO_APP] }, []), [], 'repo is always known');
});

test('the block is written once, and a block added to a text keeps the rest', () => {
  const text = withBrowser('Body', { apps: ['shop'] });
  assert.equal(readBrowser(text).value.apps[0], 'shop');
  assert.ok(text.startsWith('Body'));
  assert.deepEqual(readBrowser(withBrowser(text, { apps: ['wiki'] })).value.apps, ['wiki'], 'a second write replaces the first');
  assert.match(browserBlock({ apps: ['a'] }), /^```browser\n.*\n```$/s);
});

test('an app a run asks for is added once when the settings hold it; otherwise the reason names it', () => {
  assert.equal(askedApp(['x']), null);
  assert.equal(askedApp({ app: ' shop ' }), 'shop');
  const got = addApp('Words', 'shop', ['shop']);
  assert.deepEqual(readBrowser(got.body).value.apps, ['shop']);
  assert.deepEqual(readBrowser(addApp(got.body, 'repo', ['shop']).body).value.apps, ['shop', 'repo']);
  assert.match(addApp(got.body, 'shop', ['shop']).why, /holds already/, 'at most once for each app');
  assert.match(addApp('Words', 'moon', ['shop']).why, /moon.*Known names: repo, shop/);
  assert.match(addApp('```browser\n{ no\n```', 'shop', ['shop']).why, /not valid JSON/);
  assert.match(addApp('Words', '', []).why, /names none/);
});

test('the app of a repository is found by the repo its settings name', () => {
  assert.equal(repoApp(apps, 'alpha'), 'shop');
  assert.equal(repoApp(apps, 'beta'), null);
  assert.equal(repoApp(apps, null), null, 'no repository matches no app, one with no repo too');
  assert.equal(repoApp(undefined, 'alpha'), null);
});
