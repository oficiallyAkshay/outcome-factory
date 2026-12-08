import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, update, latest } from '../src/update.mjs';
import { serviceFile } from '../adapters/platform/index.mjs';

const release = (tag, assets = [`outcome-factory-${tag.slice(1)}.tgz`]) => async () => ({ ok: true, json: async () => ({ tag_name: tag, assets: assets.map(name => ({ name, browser_download_url: `https://x/${name}` })) }) });

test('versions compare as numbers, and a pre-release sorts first', () => {
  assert.equal(compare('0.10.0', '0.9.9'), 1);
  assert.equal(compare('v1.2.3', '1.2.3'), 0);
  assert.equal(compare('1.0.0-beta', '1.0.0'), -1);
  assert.equal(compare('0.1.0', '0.2.0'), -1);
});

test('the latest release needs its npm package to count', async () => {
  assert.deepEqual(await latest({ repo: 'o/r', fetchImpl: release('v0.2.0') }), { version: '0.2.0', tarball: 'https://x/outcome-factory-0.2.0.tgz' });
  assert.equal(await latest({ repo: 'o/r', fetchImpl: release('v0.2.0', ['OutcomeFactory.dmg']) }), null);
});

test('a newer release installs from its tarball; a current one or a git copy does not', async () => {
  const calls = [];
  const exec = (cmd, args) => { calls.push([cmd, ...args].join(' ')); return { status: 0, stdout: '', stderr: '' }; };
  assert.equal((await update({ current: '0.2.0', repo: 'o/r', fetchImpl: release('v0.2.0'), exec, isGlobal: () => true })).state, 'current');
  assert.equal((await update({ current: '0.1.0', repo: 'o/r', fetchImpl: release('v0.2.0'), exec, isGlobal: () => false })).state, 'available');
  assert.deepEqual(calls, []);
  const r = await update({ current: '0.1.0', repo: 'o/r', fetchImpl: release('v0.2.0'), exec, isGlobal: () => true });
  assert.deepEqual(r, { state: 'installed', version: '0.2.0' });
  assert.deepEqual(calls, ['npm install --global --no-fund --no-audit https://x/outcome-factory-0.2.0.tgz']);
  const bad = await update({ current: '0.1.0', repo: 'o/r', fetchImpl: release('v0.2.0'), exec: () => ({ status: 1, stderr: 'EACCES' }), isGlobal: () => true });
  assert.equal(bad.state, 'failed');
});

test('the services leave handed-over jobs running and tell the engine it is supervised', () => {
  const mac = serviceFile({ bin: '/b', config: '/c', home: '/h', os: 'darwin', node: '/n' }).body;
  assert.match(mac, /AbandonProcessGroup<\/key><true\/>/);
  assert.match(mac, /OF_SUPERVISED/);
  const linux = serviceFile({ bin: '/b', config: '/c', home: '/h', os: 'linux', node: '/n' }).body;
  assert.match(linux, /KillMode=process/);
  assert.match(linux, /Environment=OF_SUPERVISED=1/);
});

test('an app-managed engine unpacks the new version beside the old one and switches the current link', async () => {
  const { mkdtempSync, readFileSync, readlinkSync, writeFileSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const home = mkdtempSync(join(tmpdir(), 'of-home-')), src = mkdtempSync(join(tmpdir(), 'of-pkg-'));
  mkdirSync(join(src, 'package'));
  writeFileSync(join(src, 'package', 'package.json'), JSON.stringify({ name: 'outcome-factory', version: '0.2.0' }));
  mkdirSync(join(src, 'package', 'bin'));
  writeFileSync(join(src, 'package', 'bin', 'of.mjs'), "console.log('0.2.0');");
  execFileSync('tar', ['-czf', join(src, 'p.tgz'), '-C', src, 'package']);
  const tgz = readFileSync(join(src, 'p.tgz'));
  const fetchImpl = async url => (url.includes('api.github.com') ? release('v0.2.0')() : { ok: true, arrayBuffer: async () => tgz });
  const r = await update({ current: '0.1.0', repo: 'o/r', managed: home, fetchImpl });
  assert.deepEqual(r, { state: 'installed', version: '0.2.0' });
  assert.equal(readlinkSync(join(home, 'current')), '0.2.0');
  assert.equal(JSON.parse(readFileSync(join(home, 'current', 'package.json'), 'utf8')).version, '0.2.0');
});

test('an engine update that fails its health probe keeps the running version', async () => {
  const { mkdtempSync, readFileSync, readlinkSync, writeFileSync, mkdirSync, symlinkSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const home = mkdtempSync(join(tmpdir(), 'of-home-')), src = mkdtempSync(join(tmpdir(), 'of-pkg-'));
  mkdirSync(join(home, '0.1.0')); symlinkSync('0.1.0', join(home, 'current'));
  mkdirSync(join(src, 'package', 'bin'), { recursive: true });
  writeFileSync(join(src, 'package', 'package.json'), JSON.stringify({ name: 'outcome-factory', version: '0.2.0' }));
  writeFileSync(join(src, 'package', 'bin', 'of.mjs'), "throw new Error('broken build');");
  execFileSync('tar', ['-czf', join(src, 'p.tgz'), '-C', src, 'package']);
  const tgz = readFileSync(join(src, 'p.tgz'));
  const fetchImpl = async url => (url.includes('api.github.com') ? release('v0.2.0')() : { ok: true, arrayBuffer: async () => tgz });
  const r = await update({ current: '0.1.0', repo: 'o/r', managed: home, fetchImpl });
  assert.equal(r.state, 'failed');
  assert.match(r.error, /not healthy/);
  assert.equal(readlinkSync(join(home, 'current')), '0.1.0', 'the current link still points at the running version');
  assert.ok(!existsSync(join(home, '0.2.0')), 'the unhealthy version is not kept');
});

test('every npm and tar call of an update has a timeout, and a hung npm leaves the update failed', async () => {
  const seen = [];
  const exec = (cmd, args, o) => { seen.push(o.timeout); return { status: null, error: new Error('spawnSync npm ETIMEDOUT'), stderr: '' }; };
  const r = await update({ current: '0.1.0', repo: 'o/r', exec, fetchImpl: release('v0.2.0'), isGlobal: () => true });
  assert.equal(r.state, 'failed');
  assert.match(r.error, /ETIMEDOUT/);
  assert.ok(seen.length && seen.every(t => t > 0));
});
