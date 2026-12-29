import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, update, latest, newestVersion, updateHours, notesFeed, notesSince, linkCommand } from '../src/update.mjs';
import { periodic } from '../src/intake.mjs';
import { serviceFile } from '../adapters/platform/index.mjs';
import { fileURLToPath } from 'node:url';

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

test('the timed check reads the redirect of the release page and asks the API only for a newer release', async () => {
  const asked = [];
  const page = to => async (url, init) => { asked.push(url); return url.startsWith('https://github.com/') ? { status: 302, headers: { get: h => (h === 'location' ? to : null) } } : release('v0.2.0')(url, init); };
  const at = 'https://github.com/o/r/releases/tag/v0.2.0';
  assert.equal(await newestVersion({ repo: 'o/r', fetchImpl: page(at) }), '0.2.0');
  assert.equal(await newestVersion({ repo: 'o/r', fetchImpl: page('https://github.com/o/r/releases') }), null, 'no release yet');
  asked.length = 0;
  assert.equal((await update({ current: '0.2.0', peek: true, repo: 'o/r', fetchImpl: page(at) })).state, 'current');
  assert.deepEqual(asked, ['https://github.com/o/r/releases/latest'], 'no API read');
  assert.equal((await update({ current: '0.1.0', peek: true, repo: 'o/r', fetchImpl: page(at), isGlobal: () => false })).state, 'available');
  assert.equal(asked.at(-1), 'https://api.github.com/repos/o/r/releases/latest');
  assert.equal((await update({ current: '0.1.0', peek: true, repo: 'o/r', fetchImpl: async () => ({ status: 500 }) })).state, 'failed');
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

test('a running engine with default settings installs a release published a minute earlier; an everyHours config keeps its interval', async () => {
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
  assert.deepEqual(await fresh(M + M / 2), ['current']); // not yet due
  assert.deepEqual(await fresh(2 * M), ['current', 'installed']); // a minute later it is in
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
const HEALTHY = `#!/usr/bin/env node
import { writeFileSync, mkdirSync } from 'node:fs'; import { createServer } from 'node:http';
const [cmd, arg] = process.argv.slice(2);
if (cmd === 'init') { mkdirSync(arg, { recursive: true }); writeFileSync(arg + '/outcome-factory.json', '{}'); }
if (cmd === 'version') console.log('0.2.0');
if (cmd === 'serve') { const s = createServer((q, r) => r.end(JSON.stringify({ version: '0.2.0' }))); s.listen(0, '127.0.0.1', () => console.log('api on http://127.0.0.1:' + s.address().port)); }`;
async function tarball(bin = HEALTHY) {
  const { mkdtempSync, readFileSync, writeFileSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const src = mkdtempSync(join(tmpdir(), 'of-pkg-'));
  mkdirSync(join(src, 'package', 'bin'), { recursive: true });
  writeFileSync(join(src, 'package', 'package.json'), JSON.stringify({ name: 'outcome-factory', version: '0.2.0', type: 'module' }));
  writeFileSync(join(src, 'package', 'bin', 'of.mjs'), bin, { mode: 0o755 }); // a release's bin/of.mjs is executable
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

test('a download that stops half way ends the update as failed, and the next one installs', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'of-home-')), good = await tarball();
  const stuck = async url => (url.includes('api.github.com') ? good(url) : { ok: true, arrayBuffer: () => new Promise(() => {}) });
  const r = await update({ current: '0.1.0', repo: 'o/r', managed: home, fetchImpl: stuck, downloadMs: 30 });
  assert.equal(r.state, 'failed');
  assert.match(r.error, /the download did not finish/);
  assert.equal((await update({ current: '0.1.0', repo: 'o/r', managed: home, fetchImpl: good })).state, 'installed');
});

test('install and update leave an outcome-factory command on PATH that runs the current engine, and a command of another program stays', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, readlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, dirname, delimiter } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const home = mkdtempSync(join(tmpdir(), 'of-home-')), bin = mkdtempSync(join(tmpdir(), 'of-bin-'));
  mkdirSync(join(home, '0.1.0', 'bin'), { recursive: true });
  writeFileSync(join(home, '0.1.0', 'bin', 'of.mjs'), "#!/usr/bin/env node\nconsole.log('0.1.0')\n", { mode: 0o755 });
  symlinkSync('0.1.0', join(home, 'current'));
  const PATH = [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter);
  const command = () => execFileSync('outcome-factory', ['version'], { env: { PATH }, encoding: 'utf8' }).trim();
  assert.equal(linkCommand(home, bin), null); // the app's install: the engine starts with OF_ENGINE_HOME and links the command
  assert.equal(command(), '0.1.0');
  const r = await update({ current: '0.1.0', repo: 'o/r', managed: home, bin, fetchImpl: await tarball() });
  assert.deepEqual(r, { state: 'installed', version: '0.2.0' });
  assert.equal(command(), '0.2.0');
  const other = mkdtempSync(join(tmpdir(), 'of-bin-'));
  writeFileSync(join(other, 'outcome-factory'), 'another program');
  assert.match(linkCommand(home, other), /another program's command: left as it is/);
  assert.equal(readFileSync(join(other, 'outcome-factory'), 'utf8'), 'another program');
  assert.match(linkCommand(home, join(other, 'outcome-factory', 'bin')), /outcome-factory: ENOTDIR/); // a folder it cannot make is said, never thrown
  const live = mkdtempSync(join(tmpdir(), 'of-bin-')), prog = join(live, 'prog'); writeFileSync(prog, 'x');
  symlinkSync(prog, join(live, 'outcome-factory'));
  assert.match(linkCommand(home, live), /another program's command: left as it is/); // a live link to another program stays
  assert.equal(readlinkSync(join(live, 'outcome-factory')), prog);
  const dead = mkdtempSync(join(tmpdir(), 'of-bin-')); symlinkSync(join(dead, 'gone', 'of.mjs'), join(dead, 'outcome-factory'));
  assert.equal(linkCommand(home, dead), null); // a dangling link is repaired
  assert.equal(readlinkSync(join(dead, 'outcome-factory')), join(home, 'current', 'bin', 'of.mjs'));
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

test('the notes feed is read from the newest release, checked against its schema, and cut to the versions after since, newest first', async () => {
  const e = (version, sentence) => ({ version, date: '2026-12-10', title: `Use ${sentence}`, sentence });
  const feed = { entries: [e('0.10.0', 'Export a board as CSV'), e('0.10.0', 'Serve notes'), e('0.9.0', 'Pick a lane'), e('0.2.0', 'Old')] };
  let asked = null;
  const got = await notesFeed({ repo: 'o/r', fetchImpl: async url => (asked = url, { ok: true, status: 200, json: async () => feed }) });
  assert.equal(asked, 'https://github.com/o/r/releases/latest/download/notes.json');
  assert.deepEqual(notesSince(got, '0.9.0').map(x => x.sentence), ['Export a board as CSV', 'Serve notes'], 'only newer versions, in feed order');
  // No published feed holds the older entry shape (audience, line, media): such an entry is refused by the schema, not read.
  const older = { version: '0.3.0', date: '2026-12-01', title: 'T', line: 'L', audience: 'app', media: { kind: 'still', url: 'https://x/a.png' } };
  await assert.rejects(notesFeed({ repo: 'o/r', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ entries: [older] }) }) }), /schema/);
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

// A release like 0.55.0: it serves a fresh database, but it reads a column an existing database does not have yet.
const READS_NEW_COLUMN = `${HEALTHY}
if (cmd === 'probe-db') { const { DatabaseSync } = await import('node:sqlite'); new DatabaseSync(arg).prepare('SELECT added_later FROM tickets').all(); console.log('ok'); }`;

test('an update whose new code cannot read a copy of the live work database fails, keeps the old version, and leaves the live file as it was', async () => {
  const { mkdtempSync, mkdirSync, symlinkSync, readlinkSync, existsSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const { open } = await import('../src/db.mjs');
  const home = mkdtempSync(join(tmpdir(), 'of-home-'));
  mkdirSync(join(home, '0.1.0')); symlinkSync('0.1.0', join(home, 'current'));
  const live = join(mkdtempSync(join(tmpdir(), 'of-live-')), 'work.db');
  const made = open(live); made.close(); // a database at this engine's schema, without the column the release reads
  const sum = () => createHash('sha256').update(readFileSync(live)).digest('hex');
  const before = sum();
  const r = await update({ current: '0.1.0', repo: 'o/r', managed: home, db: live, fetchImpl: await tarball(READS_NEW_COLUMN) });
  assert.equal(r.state, 'failed');
  assert.match(r.error, /^check: the work database: .*no such column: added_later/);
  assert.equal(readlinkSync(join(home, 'current')), '0.1.0');
  assert.equal(existsSync(join(home, '0.2.0')), false);
  assert.equal(sum(), before, 'the live file is not written');
  // A live file that is no database cannot be copied: that fails the check too, and switches nothing.
  const junk = join(mkdtempSync(join(tmpdir(), 'of-live-')), 'work.db');
  (await import('node:fs')).writeFileSync(junk, 'not a database'.repeat(400));
  const j = await update({ current: '0.1.0', repo: 'o/r', managed: home, db: junk, fetchImpl: await tarball(READS_NEW_COLUMN) });
  assert.match(j.error, /^check: the work database could not be copied: /);
  assert.equal(readlinkSync(join(home, 'current')), '0.1.0');
  // The same release on a database that has the column passes, so the read of the copy is what failed above.
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(live); d.exec('ALTER TABLE tickets ADD COLUMN added_later TEXT'); d.close();
  assert.deepEqual(await update({ current: '0.1.0', repo: 'o/r', managed: home, db: live, fetchImpl: await tarball(READS_NEW_COLUMN) }), { state: 'installed', version: '0.2.0' });
});

test('probe-db answers the board from a work database, and names the failure on one it cannot open', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { open } = await import('../src/db.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'of-probe-db-'));
  const good = join(dir, 'work.db'); open(good).close();
  const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
  const ok = spawnSync(process.execPath, [bin, 'probe-db', good], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /answers the board/);
  const bad = join(dir, 'bad.db'); writeFileSync(bad, 'not a database, but long enough to be read as one'.repeat(200));
  const no = spawnSync(process.execPath, [bin, 'probe-db', bad], { encoding: 'utf8' });
  assert.equal(no.status, 1);
  assert.match(no.stderr, /probe-db Error: /);
  // A database that opens, but holds a row the board's ticket list cannot read: the failed read and its reason.
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(good); d.exec("INSERT INTO tickets (id, source, title, updated, labels) VALUES ('T-1', 'local', 'x', 1, 'not json')"); d.close();
  const read = spawnSync(process.execPath, [bin, 'probe-db', good], { encoding: 'utf8' });
  assert.equal(read.status, 1);
  assert.match(read.stderr, /GET \/api\/tickets answered 500: .*not valid JSON/);
});

test('update --check with no config and no release repository says this is the latest', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const env = { ...process.env }; delete env.OF_RELEASE_REPO;
  const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [bin, 'update', '--check', '--config', join(mkdtempSync(join(tmpdir(), 'of-none-')), 'none.json')], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /is the latest/);
});

test('the copy of the live work database runs off the engine thread: a locked database leaves the timers running and fails the check', async () => {
  const { mkdtempSync, mkdirSync, symlinkSync, readlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const home = mkdtempSync(join(tmpdir(), 'of-home-'));
  mkdirSync(join(home, '0.1.0')); symlinkSync('0.1.0', join(home, 'current'));
  const live = join(mkdtempSync(join(tmpdir(), 'of-live-')), 'work.db');
  const lock = new DatabaseSync(live); lock.exec('CREATE TABLE t (a); BEGIN EXCLUSIVE; INSERT INTO t VALUES (1)'); // a writer holds the file: the copy waits 5 s, then fails
  let last = Date.now(), gap = 0;
  const tick = setInterval(() => { const now = Date.now(); gap = Math.max(gap, now - last); last = now; }, 20);
  try {
    const r = await update({ current: '0.1.0', repo: 'o/r', managed: home, db: live, fetchImpl: await tarball() });
    await new Promise(ok => setTimeout(ok, 100)); // a tick after the update, so a hold that ends with it is measured
    assert.match(r.error, /^check: the work database could not be copied: .*locked/);
    assert.equal(readlinkSync(join(home, 'current')), '0.1.0');
    assert.ok(gap < 4000, `the engine thread was held ${gap} ms while the copy waited 5 s on the lock`);
  } finally { clearInterval(tick); lock.exec('ROLLBACK'); lock.close(); }
});

test('an update does not switch while the live work database fails its damage check', async () => {
  const { mkdtempSync, mkdirSync, symlinkSync, readlinkSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { open } = await import('../src/db.mjs');
  const home = mkdtempSync(join(tmpdir(), 'of-home-'));
  mkdirSync(join(home, '0.1.0')); symlinkSync('0.1.0', join(home, 'current'));
  const live = join(mkdtempSync(join(tmpdir(), 'of-live-')), 'work.db');
  const made = open(live);
  made.raw.exec(`PRAGMA ignore_check_constraints=ON; INSERT INTO reports (outcome,kind,at,body) VALUES ('bad','neither',1,'{}')`);
  made.close();
  const r = await update({ current: '0.1.0', repo: 'o/r', managed: home, db: live, fetchImpl: await tarball() });
  assert.match(r.error, /^check: the work database failed its integrity check/);
  assert.equal(readlinkSync(join(home, 'current')), '0.1.0');
  assert.equal(existsSync(join(home, '0.2.0')), false);
});

// A release cut from an earlier commit: it knows no `receiver` setting, so it refuses the live file (0.149.0 did, and died in a loop).
const REFUSES_SETTING = `${HEALTHY}
if (cmd === 'probe-config') { const { readFileSync } = await import('node:fs'); if (readFileSync(arg, 'utf8').includes('receiver')) { console.error('probe-config Error: invalid config: $.adapters.agent.remoteSlots.receiver: unknown field'); process.exit(1); } console.log('the settings load'); }`;

test('an update whose new code refuses the live settings is not switched to, and the live files stay as they were', async () => {
  const { mkdtempSync, mkdirSync, symlinkSync, readlinkSync, existsSync, readFileSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const { open } = await import('../src/db.mjs');
  const home = mkdtempSync(join(tmpdir(), 'of-home-'));
  mkdirSync(join(home, '0.1.0')); symlinkSync('0.1.0', join(home, 'current'));
  const dir = mkdtempSync(join(tmpdir(), 'of-live-'));
  const live = join(dir, 'work.db'), config = join(dir, 'outcome-factory.json');
  open(live).close();
  const sum = f => createHash('sha256').update(readFileSync(f)).digest('hex');
  writeFileSync(config, JSON.stringify({ adapters: { agent: { remoteSlots: { receiver: 'a-made-up-value' } } } }));
  const before = [sum(config), sum(live)];
  const r = await update({ current: '0.1.0', repo: 'o/r', managed: home, db: live, config, fetchImpl: await tarball(REFUSES_SETTING) });
  assert.equal(r.state, 'failed');
  assert.match(r.error, /^check: version 0\.2\.0 refuses the live settings: invalid config: \$\.adapters\.agent\.remoteSlots\.receiver: unknown field$/);
  assert.doesNotMatch(r.error, /made-up-value/);
  assert.equal(readlinkSync(join(home, 'current')), '0.1.0', 'the running version stays');
  assert.equal(existsSync(join(home, '0.2.0')), false);
  assert.deepEqual([sum(config), sum(live)], before, 'the settings file and the work database are not written');
  // The next check tries the newest release again: one that accepts the same file is installed as before.
  assert.deepEqual(await update({ current: '0.1.0', repo: 'o/r', managed: home, db: live, config, fetchImpl: await tarball(`${HEALTHY}\nif (cmd === 'probe-config') console.log('ok');`) }), { state: 'installed', version: '0.2.0' });
  assert.deepEqual([sum(config), sum(live)], before);
});

test('the real probe-config loads a valid settings file and names only the path of a refused one', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'of-cfg-')), file = join(dir, 'outcome-factory.json');
  writeFileSync(file, '{}');
  assert.equal(spawnSync(process.execPath, [bin, 'probe-config', file], { encoding: 'utf8' }).status, 0);
  writeFileSync(file, JSON.stringify({ nonsenseSetting: 'a-made-up-value' }));
  const bad = spawnSync(process.execPath, [bin, 'probe-config', file], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /nonsenseSetting: unknown field/);
  assert.doesNotMatch(bad.stderr, /made-up-value/);
  writeFileSync(file, '{"a": "a-made-up-value" oops');
  const junk = spawnSync(process.execPath, [bin, 'probe-config', file], { encoding: 'utf8' });
  assert.equal(junk.status, 1);
  assert.doesNotMatch(junk.stderr, /made-up-value/);
});

// 2026-12-27: the link had moved, the engine never restarted, and the next timed update checked the same version again.
test('a failed second check never removes the version the current link points at', async () => {
  const { mkdtempSync, existsSync, readlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'of-home-')), fetchImpl = await tarball();
  assert.equal((await update({ current: '0.1.0', repo: 'o/r', managed: home, fetchImpl })).state, 'installed');
  const r = await update({ current: '0.1.0', repo: 'o/r', managed: home, fetchImpl, check: async () => 'no answer in time' });
  assert.equal(r.state, 'failed');
  assert.equal(readlinkSync(join(home, 'current')), '0.2.0');
  assert.ok(existsSync(join(home, 'current', 'package.json')));
});

test('an app-managed update installs the optional dependencies beside the new version, and a failed install does not fail the update', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const src = mkdtempSync(join(tmpdir(), 'of-pkg-'));
  mkdirSync(join(src, 'package', 'bin'), { recursive: true });
  writeFileSync(join(src, 'package', 'package.json'), JSON.stringify({ name: 'outcome-factory', version: '0.2.0', type: 'module', optionalDependencies: { 'puppeteer-core': '1.0.0' } }));
  writeFileSync(join(src, 'package', 'bin', 'of.mjs'), HEALTHY, { mode: 0o755 });
  execFileSync('tar', ['-czf', join(src, 'p.tgz'), '-C', src, 'package']);
  const tgz = readFileSync(join(src, 'p.tgz'));
  const fetchImpl = async url => (url.includes('api.github.com') ? release('v0.2.0')() : { ok: true, arrayBuffer: async () => tgz });
  const run = fail => { const calls = []; const exec = async (cmd, args, o) => {
    if (cmd === 'tar') { try { execFileSync(cmd, args); return { status: 0 }; } catch (e) { return { status: 1, stderr: String(e) }; } }
    calls.push({ cmd, args, cwd: o.cwd });
    if (!fail) { mkdirSync(join(o.cwd, 'node_modules', 'puppeteer-core'), { recursive: true }); writeFileSync(join(o.cwd, 'node_modules', 'puppeteer-core', 'package.json'), '{}'); }
    return { status: fail ? 1 : 0, stderr: '' };
  }; return { calls, exec }; };
  for (const fail of [false, true]) {
    const home = mkdtempSync(join(tmpdir(), 'of-home-'));
    mkdirSync(join(home, '0.1.0')); symlinkSync('0.1.0', join(home, 'current'));
    const { calls, exec } = run(fail);
    const r = await update({ current: '0.1.0', repo: 'o/r', managed: home, exec, fetchImpl });
    assert.deepEqual(r, { state: 'installed', version: '0.2.0' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'npm');
    assert.equal(calls[0].args[0], 'install');
    assert.equal(calls[0].cwd, join(home, '0.2.0'));
    assert.equal(existsSync(join(home, '0.2.0', 'node_modules', 'puppeteer-core', 'package.json')), !fail);
  }
});

test('packed notes answer from the package with no network: every entry up to the installed version, each with its svg', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { packedNotes, packedPicture } = await import('../src/update.mjs');
  const root = mkdtempSync(join(tmpdir(), 'packed-'));
  const link = (tag, n) => `https://github.com/o/r/releases/download/${tag}/${n}`;
  const e = (version, n) => ({ version, date: '2026-12-01', title: `Note ${n}`, sentence: `Sentence ${n}`, picture: link(`v${version}`, `${n}.svg`) });
  mkdirSync(join(root, 'notes'), { recursive: true });
  writeFileSync(join(root, 'notes', 'notes.json'), JSON.stringify({ entries: [e('0.3.0', 'c'), e('0.2.0', 'b'), e('0.1.0', 'a')] }));
  for (const [v, n] of [['0.3.0', 'c'], ['0.2.0', 'b']]) { mkdirSync(join(root, 'notes', 'pictures', `v${v}`), { recursive: true }); writeFileSync(join(root, 'notes', 'pictures', `v${v}`, `${n}.svg`), `<svg id="${n}"/>`); }
  const got = packedNotes({ root, version: '0.2.0' });
  assert.deepEqual(got.entries.map(x => x.version), ['0.2.0', '0.1.0'], 'a note never shows before its feature is installed');
  assert.equal(got.entries[0].svg, '<svg id="b"/>');
  assert.equal('svg' in got.entries[1], false, 'a picture the package lacks is left out, not invented');
  assert.equal(packedPicture('v0.3.0', 'c.svg', { root }).toString(), '<svg id="c"/>');
  assert.equal(packedPicture('..', 'c.svg', { root }), null);
  assert.equal(packedNotes({ root: join(root, 'none') }), null, 'a checkout holds no feed');
});
