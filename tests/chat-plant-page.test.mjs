// Which page the planted chat press opens (src/chat-plant.mjs, src/page-source.mjs pressedPage) and what its record keeps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { plantedPress, browserDrive } from '../src/chat-plant.mjs';
import { pressedPage, pageReleases } from '../src/page-source.mjs';
import { readPresses, chatOpens } from '../src/chat-presses.mjs';

const MAIN = 'm'.repeat(12);
const holdsMain = async c => c === MAIN || c === 'newer-release';
const dev = { source: 'dev', commit: 'aaa76a9c3ced', branch: 'claude/footer-cell-icons', stamp: '99999999999999' };

test('a development copy at an old commit is set aside for the newest release that holds main', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-store-'));
  for (const [name, commit, version] of [['r1', 'old-release', '20261201000000'], ['r2', 'newer-release', '20261220000000'], ['r3', 'newest-old', '20261225000000']]) {
    mkdirSync(join(root, name)); writeFileSync(join(root, name, 'page.json'), JSON.stringify({ commit, branch: 'main', version }));
  }
  mkdirSync(join(root, 'current'));
  writeFileSync(join(root, 'current', 'page.json'), JSON.stringify({ dev: '/nowhere' }));
  const releases = await pageReleases(join(root, 'current'));
  assert.deepEqual(releases.map(r => r.commit), ['newest-old', 'newer-release', 'old-release']);
  const r = await pressedPage({ served: dev, releases, holdsMain });
  assert.equal(r.behind, true);
  assert.equal(r.dir, join(root, 'r2'));
  assert.deepEqual(r.page, { source: 'pinned', commit: 'newer-release', branch: 'main' });
});

test('a served page that holds main is pressed as served', async () => {
  const served = { source: 'pinned', commit: MAIN, branch: 'main', stamp: '20261220000000' };
  const r = await pressedPage({ served, releases: [{ dir: '/x', commit: 'newer-release' }], holdsMain });
  assert.deepEqual(r, { page: { source: 'pinned', commit: MAIN, branch: 'main' }, dir: null, behind: false });
  const co = await pressedPage({ served: { ...served, source: 'checkout' }, releases: [], holdsMain });
  assert.equal(co.behind, false);
});

test('the press opens the release, and its record and the why keep the page', async () => {
  const db = open(':memory:'), seen = [];
  const pick = async () => ({ page: { source: 'pinned', commit: 'newer-release', branch: 'main' }, dir: '/rel', behind: true });
  await plantedPress(db, async ctx => { seen.push(ctx.pageDir); ctx.start(); ctx.end('failed', 'the app drew no x within 90 seconds'); }, () => 1000, pick);
  assert.deepEqual(seen, ['/rel']);
  const [p] = readPresses(db);
  assert.deepEqual(p.page, { source: 'pinned', commit: 'newer-release', branch: 'main', behind: true });
  const why = chatOpens(db, 1_000_000).why.join('\n');
  assert.match(why, /page pinned newer-releas on main/);
  assert.match(why, /development copy that is behind main/);
});

test('the browser is given the release folder to open', async () => {
  const urls = [];
  const page = { setRequestInterception() {}, on() {}, goto: async u => { urls.push(u); throw new Error('stop'); }, screenshot() {} };
  const load = async () => ({ default: { launch: async () => ({ newPage: async () => page, close: async () => {} }) } });
  let closed = false;
  const db = open(':memory:');
  const pick = async () => ({ page: { source: 'pinned', commit: 'c', branch: null }, dir: '/rel', behind: true });
  await plantedPress(db, browserDrive({ url: 'http://engine:1', chrome: '/bin/chrome', load, serve: async dir => ({ url: `http://rel:9/${dir.length}`, close: () => { closed = true; } }) }), () => 1000, pick);
  assert.match(urls[0], /^http:\/\/rel:9\/4\?/);
  assert.equal(closed, true);
});

test('the pick needs no config: it asks the app repository by default and pageRepo false turns it off', async () => {
  const asked = [];
  const kernel = { get: async url => { asked.push(url); return { body: { status: 'behind' } }; } };
  const root = mkdtempSync(join(tmpdir(), 'of-pick-'));
  mkdirSync(join(root, 'current'));
  writeFileSync(join(root, 'current', 'page.json'), JSON.stringify({ commit: 'abc', branch: 'main' }));
  const { pagePick } = await import('../src/page-source.mjs');
  const r = await pagePick({ web: join(root, 'current') }, kernel)();
  assert.equal(r.page.commit, 'abc');
  assert.equal(asked.length, 0); // a pinned page is pressed as served without a question
  assert.equal(await pagePick({ web: join(root, 'current'), chatPlant: { pageRepo: false } }, kernel)(), null);
});
