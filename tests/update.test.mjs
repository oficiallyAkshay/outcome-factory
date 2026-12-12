import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, update, latest, updateHours, notesFeed, notesSince } from '../src/update.mjs';
import { periodic } from '../src/intake.mjs';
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

test('a release answer that is not ok is a failed check, except a missing release', async () => {
  const answer = status => async () => ({ ok: false, status });
  assert.equal(await latest({ repo: 'o/r', fetchImpl: answer(404) }), null);
  assert.equal((await update({ current: '0.1.0', repo: 'o/r', fetchImpl: answer(404) })).state, 'current');
  const r = await update({ current: '0.1.0', repo: 'o/r', fetchImpl: answer(403) });
  assert.equal(r.state, 'failed');
  assert.match(r.error, /403/);
});

test('a newer release installs from its tarball; a current one or a git copy does not', async () => {
  const calls = [];
  const exec = (cmd, args) => { calls.push([cmd, ...args].join(' ')); return { status: 0, stdout: '', stderr: '' }; };
  assert.equal((await update({ current: '0.2.0', repo: 'o/r', fetchImpl: release('v0.2.0'), exec, isGlobal: () => true })).state, 'current');
  assert.equal((await update({ current: '0.1.0', repo: 'o/r', fetchImpl: release('v0.2.0'), exec, isGlobal: () => false })).state, 'available');
  assert.deepEqual(calls, []);
  const r = await update({ current: '0.1.0', repo: 'o/r', fetchImpl: release('v0.2.0'), exec, isGlobal: () => true, check: async () => null });
  assert.deepEqual(r, { state: 'installed', version: '0.2.0' });
  assert.equal(calls.length, 2); // staged and checked first, then installed globally
  assert.equal(calls[1], 'npm install --global --no-fund --no-audit https://x/outcome-factory-0.2.0.tgz');
  const bad = await update({ current: '0.1.0', repo: 'o/r', fetchImpl: release('v0.2.0'), exec: () => ({ status: 1, stderr: 'EACCES' }), isGlobal: () => true });
  assert.equal(bad.state, 'failed');
});

test('a running engine with default settings installs a release published 5 minutes earlier; an everyHours config keeps its interval', async () => {
  const M = 60_000;
  const engine = (cfg, tag) => {
    let t = 0;
    const got = [];
    // The same task serve wires: its interval from the config, its first check a minute after start.
    const due = periodic({ update: { hours: () => updateHours(cfg), first: M, run: async () => got.push(await update({ current: '0.1.0', repo: 'o/r', fetchImpl: release(tag()), exec: () => ({ status: 0 }), isGlobal: () => true, check: async () => null })) } }, { now: () => t });
    return async at => { t = at; await due(); await new Promise(ok => setImmediate(ok)); return got.map(r => r.state); };
  };
  let tag = 'v0.1.0';
  const fresh = engine({}, () => tag);
  assert.deepEqual(await fresh(M), ['current']);
  tag = 'v0.2.0'; // published just after the first check
  assert.deepEqual(await fresh(5 * M), ['current']); // not yet due
  assert.deepEqual(await fresh(M + 5 * M), ['current', 'installed']); // 5 minutes later it is in
  tag = 'v0.1.0';
  const old = engine({ everyHours: 6 }, () => tag);
  await old(M);
  tag = 'v0.2.0';
  assert.deepEqual(await old(5 * 60 * M), ['current']); // as before: the next check is 6 hours after the last
  assert.deepEqual(await old(6 * 60 * M + M), ['current', 'installed']);
  assert.equal(updateHours({ everyMinutes: 30 }), 0.5);
  assert.equal(updateHours({ everyHours: 12, everyMinutes: 30 }), 12);
});

test('the services leave handed-over jobs running and tell the engine it is supervised', () => {
  const mac = serviceFile({ bin: '/b', config: '/c', home: '/h', os: 'darwin', node: '/n' }).body;
  assert.match(mac, /AbandonProcessGroup<\/key><true\/>/);
  assert.match(mac, /OF_SUPERVISED/);
  const linux = serviceFile({ bin: '/b', config: '/c', home: '/h', os: 'linux', node: '/n' }).body;
  assert.match(linux, /KillMode=process/);
  assert.match(linux, /Environment=OF_SUPERVISED=1/);
});

// A release tarball whose bin/of.mjs is `bin`: a tiny engine that answers `init` and `serve --port 0` like the real one.
const HEALTHY = `import { writeFileSync, mkdirSync } from 'node:fs'; import { createServer } from 'node:http';
const [cmd, arg] = process.argv.slice(2);
if (cmd === 'init') { mkdirSync(arg, { recursive: true }); writeFileSync(arg + '/outcome-factory.json', '{}'); }
if (cmd === 'serve') { const s = createServer((q, r) => r.end(JSON.stringify({ version: '0.2.0' }))); s.listen(0, '127.0.0.1', () => console.log('api on http://127.0.0.1:' + s.address().port)); }`;
async function tarball(bin = HEALTHY) {
  const { mkdtempSync, readFileSync, writeFileSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const src = mkdtempSync(join(tmpdir(), 'of-pkg-'));
  mkdirSync(join(src, 'package', 'bin'), { recursive: true });
  writeFileSync(join(src, 'package', 'package.json'), JSON.stringify({ name: 'outcome-factory', version: '0.2.0', type: 'module' }));
  writeFileSync(join(src, 'package', 'bin', 'of.mjs'), bin);
  execFileSync('tar', ['-czf', join(src, 'p.tgz'), '-C', src, 'package']);
  const tgz = readFileSync(join(src, 'p.tgz'));
  return async url => (url.includes('api.github.com') ? release('v0.2.0')() : { ok: true, arrayBuffer: async () => tgz });
}

test('an app-managed engine unpacks the new version beside the old one and switches the current link', async () => {
  const { mkdtempSync, readFileSync, readlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'of-home-'));
  const r = await update({ current: '0.1.0', repo: 'o/r', managed: home, fetchImpl: await tarball() });
  assert.deepEqual(r, { state: 'installed', version: '0.2.0' });
  assert.equal(readlinkSync(join(home, 'current')), '0.2.0');
  assert.equal(JSON.parse(readFileSync(join(home, 'current', 'package.json'), 'utf8')).version, '0.2.0');
});

test('every npm and tar call of an update has a timeout, and a hung npm leaves the update failed', async () => {
  const seen = [];
  const exec = (cmd, args, o) => { seen.push(o.timeout); return { status: null, error: new Error('spawnSync npm ETIMEDOUT'), stderr: '' }; };
  const r = await update({ current: '0.1.0', repo: 'o/r', exec, fetchImpl: release('v0.2.0'), isGlobal: () => true });
  assert.equal(r.state, 'failed');
  assert.match(r.error, /ETIMEDOUT/);
  assert.ok(seen.length && seen.every(t => t > 0));
});

test('an update whose new code fails its health probe leaves the current link on the old version and says why', async () => {
  const { mkdtempSync, mkdirSync, symlinkSync, readlinkSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'of-home-'));
  mkdirSync(join(home, '0.1.0')); symlinkSync('0.1.0', join(home, 'current'));
  const r = await update({ current: '0.1.0', repo: 'o/r', managed: home, fetchImpl: await tarball("throw new Error('broken release')") });
  assert.equal(r.state, 'failed');
  assert.match(r.error, /check: init exited 1: .*broken release/);
  assert.equal(readlinkSync(join(home, 'current')), '0.1.0');
  assert.equal(existsSync(join(home, '0.2.0')), false);
});

test('a global update stages the new version and installs nothing globally when it fails its health probe', async () => {
  const calls = [];
  const exec = (cmd, args) => { calls.push([cmd, ...args].join(' ')); return { status: 0, stdout: '', stderr: '' }; };
  const checked = [];
  const check = async (dir, version) => { checked.push([dir, version]); return 'serve did not answer: SyntaxError'; };
  const r = await update({ current: '0.1.0', repo: 'o/r', fetchImpl: release('v0.2.0'), exec, isGlobal: () => true, check });
  assert.deepEqual(r, { state: 'failed', version: '0.2.0', error: 'check: serve did not answer: SyntaxError' });
  assert.match(checked[0][0], /node_modules[/\\]outcome-factory$/);
  assert.equal(checked[0][1], '0.2.0');
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^npm install --prefix \S+ --no-fund --no-audit https:\/\/x\/outcome-factory-0\.2\.0\.tgz$/);
});

test('a download that does not match the SHA-256 the release states is refused, and the link stays', async () => {
  const { mkdtempSync, readlinkSync, mkdirSync, symlinkSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'of-home-'));
  mkdirSync(join(home, '0.1.0')); symlinkSync('0.1.0', join(home, 'current'));
  const files = await tarball();
  const fetchImpl = async url => {
    if (!url.includes('api.github.com')) return files(url);
    const rel = await release('v0.2.0')();
    const body = await rel.json();
    body.assets[0].digest = `sha256:${'0'.repeat(64)}`;
    return { ok: true, json: async () => body };
  };
  const r = await update({ current: '0.1.0', repo: 'o/r', managed: home, fetchImpl });
  assert.equal(r.state, 'failed');
  assert.match(r.error, /does not match the SHA-256/);
  assert.equal(readlinkSync(join(home, 'current')), '0.1.0');
  assert.equal(existsSync(join(home, '0.2.0')), false);
});

test('while npm installs, the serving process keeps running its timers', async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const bin = mkdtempSync(join(tmpdir(), 'of-slow-npm-'));
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\nsleep 1\n'); chmodSync(join(bin, 'npm'), 0o755);
  const path = process.env.PATH; process.env.PATH = `${bin}:${path}`;
  let ticks = 0; const t = setInterval(() => ticks++, 50);
  try { await update({ current: '0.1.0', repo: 'o/r', fetchImpl: release('v0.2.0'), isGlobal: () => true, check: async () => null }); }
  finally { clearInterval(t); process.env.PATH = path; }
  assert.ok(ticks >= 10, `the timer fired ${ticks} times while npm ran`);
});

test('the notes feed is read from the newest release, in today\'s shape (no audience, line as sentence, still as picture), checked against its schema, and cut to the versions after since, newest first', async () => {
  const e = (version, line, audience = 'app') => ({ version, date: '2026-12-10', title: `Use ${line}`, line, audience, media: { kind: 'none' } });
  const feed = { entries: [e('0.10.0', 'Export a board as CSV'), e('0.10.0', 'Serve notes', 'developer'), e('0.9.0', 'Pick a lane'), e('0.2.0', 'Old')] };
  let asked = null;
  const got = await notesFeed({ repo: 'o/r', fetchImpl: async url => (asked = url, { ok: true, status: 200, json: async () => feed }) });
  assert.equal(asked, 'https://github.com/o/r/releases/latest/download/notes.json');
  assert.ok(got.entries.every(x => !('audience' in x)), 'a feed released before titles loses its audience, so no App or Developer split is served');
  assert.deepEqual(notesSince(got, '0.9.0').map(x => x.sentence), ['Export a board as CSV', 'Serve notes'], 'only newer versions, in feed order');
  assert.ok(got.entries.every(x => !('line' in x) && !('media' in x)), 'an older entry is served as a sentence');
  const old = (kind, url) => ({ version: '0.3.0', date: '2026-12-01', title: 'T', line: 'L', media: { kind, url } });
  const now = await notesFeed({ repo: 'o/r', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ entries: [old('still', 'https://x/a.png'), old('motion', 'https://x/a.gif')] }) }) });
  assert.deepEqual(now.entries, [{ version: '0.3.0', date: '2026-12-01', title: 'T', sentence: 'L', picture: 'https://x/a.png' },
    { version: '0.3.0', date: '2026-12-01', title: 'T', sentence: 'L' }], 'a still is a picture; a motion is none');
  assert.deepEqual(notesSince(got, 'v0.1.0').map(x => x.version), ['0.10.0', '0.10.0', '0.9.0', '0.2.0'], '0.10 is newer than 0.9');
  assert.equal(notesSince(got).length, 4);
  assert.deepEqual(notesSince({ entries: [e('0.2.0', 'b'), e('0.3.0', 'c')] }, null).map(x => x.version), ['0.3.0', '0.2.0'], 'newest first');
  assert.deepEqual(notesSince(null, '0.1.0'), []);
  assert.equal(await notesFeed({ repo: null }), null);
  assert.equal(await notesFeed({ repo: 'o/r', fetchImpl: async () => ({ ok: false, status: 404 }) }), null, 'no release or no feed');
  await assert.rejects(notesFeed({ repo: 'o/r', fetchImpl: async () => ({ ok: false, status: 500 }) }), /500/);
  await assert.rejects(notesFeed({ repo: 'o/r', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ entries: [{ line: 'x' }] }) }) }), /schema/);
  await assert.rejects(notesFeed({ repo: 'o/r', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ entries: [{ version: '0.3.0', date: '2026-12-01', title: 'T', sentence: 'x', steps: [{ text: 'no target' }] }] }) }) }), /schema/);
  await assert.rejects(notesFeed({ repo: 'o/r', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ entries: [{ version: '0.3.0', date: '2026-12-01', sentence: 'x' }] }) }) }), /title missing/, 'an entry with no title');
});
