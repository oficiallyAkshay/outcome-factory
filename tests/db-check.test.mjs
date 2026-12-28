// The damage check of the work database: at the engine start and on each snapshot, not in a job process or a command.
import { test, mock } from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, cpSync, appendFileSync, chmodSync, utimesSync, existsSync, statSync, renameSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { open, snapshots, checkDamage, restore, SCHEMA_VERSION } from '../src/db.mjs';
import { filesDir, filePath } from '../src/blobs.mjs';
import { snapshotPass } from '../src/engine-alarm.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin/of.mjs');
const tmp = () => mkdtempSync(join(tmpdir(), 'of-check-'));
const MARK = 'page-to-damage';
// A half file that no copy has written for two hours.
const aged = f => utimesSync(f, Date.now() / 1000 - 7200, Date.now() / 1000 - 7200);
const fill = (db, rows = 200) => { const put = db.raw.prepare(`INSERT INTO events (key,source,type,at,payload) VALUES (?,'test','note',?,?)`); for (let i = 0; i < rows; i++) put.run(`k${i}`, i, JSON.stringify({ text: `${MARK} ${'x'.repeat(600)}` })); };
// Overwrites the header of one page of the events table, which no open reads.
function damage(path) {
  const buf = readFileSync(path), size = buf.readUInt16BE(16) || 65536, page = Math.floor(buf.lastIndexOf(MARK) / size) * size;
  buf.fill(0xAB, page, page + 12);
  writeFileSync(path, buf);
}
// A row that breaks a CHECK rule: quick_check reports it, and VACUUM INTO carries it into the copy.
const breakRule = db => db.raw.exec(`PRAGMA ignore_check_constraints=ON; INSERT INTO reports (outcome,kind,at,body) VALUES ('bad','neither',1,'{}'); PRAGMA ignore_check_constraints=OFF`);
const mended = db => db.raw.exec(`DELETE FROM reports WHERE outcome='bad'`);

test('a damaged file is refused at the engine start; a job process and a command open it without the check', () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    const made = open(path); fill(made); made.close();
    damage(path);
    open(path, { job: true }).close();
    open(path).close();
    assert.throws(() => open(path, { check: true }), /failed its integrity check|cannot be read/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('serve refuses a damaged file, and a status command still answers', () => {
  const dir = tmp();
  try {
    const env = { ...process.env, OF_HOME: join(dir, 'home'), OF_PORT: '0', OF_UPDATE_AUTO: '0' };
    delete env.OF_SUPERVISED; delete env.OF_REPLACES_PID;
    const of = (...args) => spawnSync(process.execPath, ['--no-warnings', bin, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(of('init', '.').status, 0);
    assert.equal(of('status').status, 0);
    const path = join(dir, readdirSync(dir, { recursive: true }).find(f => f.endsWith('.db')));
    const db = open(path); fill(db); db.close();
    damage(path);
    assert.equal(of('status').status, 0);
    const r = of('serve');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /the work database .* (failed its integrity check|cannot be read)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a job process still refuses a missing file that has snapshots, and a file that is no database', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    const db = open(path); await db.snapshot(); db.close();
    for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
    assert.throws(() => open(path, { job: true }), /snapshots of it exist/);
    writeFileSync(path, 'no database '.repeat(400));
    assert.throws(() => open(path, { job: true }), e => e.message.includes(snapshots(path)[0]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a job process skips the shape check only after an engine start of the same code', () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    // A part that open adds back to a database of this schema number (addExtras).
    const has = db => db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE name='slot_counts'`).get() !== undefined;
    const drop = () => { const d = open(path, { job: true }); d.raw.exec('DROP TABLE slot_counts'); d.close(); };
    const jobSees = () => { const d = open(path, { job: true }), seen = has(d); d.close(); return seen; };
    open(path).close(); // no engine has started on it: a job does every pass
    drop(); assert.equal(jobSees(), true);
    open(path, { check: true }).close();
    drop(); assert.equal(jobSees(), false, 'the engine start of this code checked the shape');
    open(path).close(); // any other opener still checks it
    assert.equal(jobSees(), true);
    const other = open(path); other.raw.exec(`UPDATE meta SET value='other code' WHERE key='opened_by'`); other.raw.exec('DROP TABLE slot_counts'); other.close();
    assert.equal(jobSees(), true, 'a mark of other code counts for nothing');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a damaged snapshot raises the alarm, is not listed or mirrored, and the older ones stay', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), away = join(dir, 'away'), folder = `${path}.snapshots`;
    const db = open(path, { copyTo: away });
    for (let i = 0; i < 5; i++) { await db.snapshot(); await new Promise(ok => setTimeout(ok, 3)); }
    const good = snapshots(path), mirrored = readdirSync(away);
    breakRule(db);
    for (let i = 0; i < 2; i++) {
      await snapshotPass(db);
      await new Promise(ok => setTimeout(ok, 3));
    }
    assert.match(db.alarms().find(a => a.key === 'engine:snapshot').text, /failed its integrity check/);
    assert.deepEqual(snapshots(path), good, 'no good copy goes, and the bad one is not the newest good one');
    assert.deepEqual(readdirSync(away), mirrored);
    const bad = readdirSync(folder).filter(f => f.endsWith('.bad'));
    assert.equal(bad.length, 1, 'only the newest bad copy is kept');
    assert.deepEqual(readdirSync(folder).filter(f => f.includes('.part')), []);
    mended(db);
    await snapshotPass(db);
    assert.equal(db.alarms().find(a => a.key === 'engine:snapshot' && a.count > 0), undefined);
    assert.ok(!good.includes(snapshots(path)[0]));
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a damaged page in the live file fails the snapshot and keeps the older ones', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    const made = open(path); fill(made); await made.snapshot(); made.close();
    const good = snapshots(path);
    damage(path);
    const db = open(path);
    await assert.rejects(db.snapshot(), /malformed|integrity|cannot be read/);
    assert.deepEqual(snapshots(path), good);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the check runs off the thread of the caller, and a check that cannot run is no damage', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    open(path).close();
    // The call returns while the check still runs in a process of its own. A setImmediate that must fire first is no proof: on a
    // stalled runner the child can end before the loop first turns, and its end is then read before the check phase.
    let child = null;
    const checking = checkDamage(path, { onChild: c => { child = c; } });
    assert.ok(child?.pid > 0 && child.pid !== process.pid, 'the check runs in a child process');
    assert.equal(child.exitCode, null, 'the call returned before the check ended');
    assert.equal(child.signalCode, null);
    assert.equal(await checking, null);
    assert.equal(child.exitCode, 0);
    await assert.rejects(checkDamage(join(dir, 'not-there.db')), /did not end/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The header of the file says the free list has pages it does not have. VACUUM INTO builds a whole copy from such a file.
function damagePageMap(path) {
  const buf = readFileSync(path);
  buf.writeUInt32BE(5, 36);
  writeFileSync(path, buf);
}
const alarm = db => db.alarms().find(a => a.key === 'engine:snapshot' && a.count > 0)?.text;
const later = () => new Promise(ok => setTimeout(ok, 3));

test('page-map damage that the copy hides fails the pass, and no older snapshot goes', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), folder = `${path}.snapshots`;
    const made = open(path); fill(made);
    for (let i = 0; i < 5; i++) { await made.snapshot(); await later(); }
    made.close();
    const good = snapshots(path);
    damagePageMap(path);
    const db = open(path);
    for (let i = 0; i < 2; i++) { await snapshotPass(db); await later(); }
    assert.match(alarm(db), /the work database failed its integrity check/);
    assert.deepEqual(snapshots(path), good, 'nothing is rotated while the live file is damaged');
    const held = readdirSync(folder).filter(f => f.endsWith('.held'));
    assert.equal(held.length, 1, 'the newest whole copy of the damaged file is kept aside, one only');
    assert.equal(await checkDamage(join(folder, held[0])), null);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('leftovers of earlier copies are swept before the next copy, also when it cannot be taken', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), folder = `${path}.snapshots`, away = join(dir, 'away');
    const made = open(path, { copyTo: away }); fill(made); await made.snapshot(); made.close();
    const good = snapshots(path);
    const left = ['000000000000001-v1.db.part', '000000000000001-v1.db.part-journal', '000000000000002-v1.db.gz.part', '000000000000003-v1.db.bad'];
    for (const f of left) for (const d of [folder, away]) { writeFileSync(join(d, f), 'half'); aged(join(d, f)); }
    damage(path); // the copy now fails, as on a full disk
    const db = open(path, { copyTo: away });
    await snapshotPass(db);
    assert.match(alarm(db), /malformed|integrity|cannot be read/);
    for (const d of [folder, away]) assert.deepEqual(readdirSync(d).filter(f => left.includes(f)), [], d);
    assert.deepEqual(snapshots(path), good);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the copy is taken off the thread of the caller', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    const db = open(path); fill(db);
    const ran = [], exec = db.raw.exec.bind(db.raw);
    db.raw.exec = sql => { ran.push(sql); return exec(sql); };
    let turns = 0;
    const beat = setInterval(() => turns++, 1);
    try {
      const copy = db.snapshot();
      assert.deepEqual(readdirSync(`${path}.snapshots`), [], 'no copy was made before the call returned');
      db.kv('written-meanwhile', 1); // the engine still writes while the copy runs
      assert.match(await copy, /\.db$/);
    } finally { clearInterval(beat); }
    assert.ok(turns > 0, 'the event loop turned');
    assert.deepEqual(ran.filter(s => /VACUUM/i.test(s)), []);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a copy that the child cannot write raises the same alarm, with the reason SQLite gave', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const dir = tmp(), path = join(dir, 'work.db'), folder = `${path}.snapshots`;
  try {
    const db = open(path); await db.snapshot();
    const good = snapshots(path);
    chmodSync(folder, 0o500);
    await assert.rejects(db.snapshot(), e => /unable to open/.test(e.message) && e.code === 'ERR_SQLITE_ERROR');
    await snapshotPass(db);
    assert.match(alarm(db), /^snapshot: unable to open/);
    assert.deepEqual(snapshots(path), good);
    db.close();
  } finally { chmodSync(folder, 0o700); rmSync(dir, { recursive: true, force: true }); }
});

test('the mark of the engine start is the code that was loaded, not the file on disk later', async () => {
  const dir = tmp();
  try {
    for (const part of ['src', 'adapters', 'bin', 'schemas']) cpSync(join(root, part), join(dir, part), { recursive: true });
    cpSync(join(root, 'package.json'), join(dir, 'package.json'));
    const file = join(dir, 'src/db.mjs'), loaded = readFileSync(file);
    const mod = await import(pathToFileURL(file).href);
    appendFileSync(file, '\n// a newer version, written while this one runs\n');
    const db = mod.open(join(dir, 'work.db'), { check: true });
    assert.equal(db.raw.prepare(`SELECT value FROM meta WHERE key='opened_by'`).get().value, createHash('sha256').update(loaded).digest('hex'));
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a job process opens the database as a job: it skips what the engine start of this code did', () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), engine = join(dir, 'engine.mjs');
    open(path, { check: true }).close();
    const raw = new DatabaseSync(path); raw.exec('DROP TABLE slot_counts'); raw.close();
    writeFileSync(engine, `export default async () => { throw new Error('stop after the open'); };`);
    const r = spawnSync(process.execPath, ['--no-warnings', join(root, 'src/job-process.mjs'), '--db', path, '--run', 'T-1#1', '--engine', engine], { encoding: 'utf8', timeout: 30_000 });
    assert.match(r.stderr, /stop after the open/);
    const seen = new DatabaseSync(path);
    assert.equal(seen.prepare(`SELECT 1 FROM sqlite_master WHERE name='slot_counts'`).get(), undefined);
    seen.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('tick and learn do not run the check: only serve does', () => {
  const dir = tmp();
  try {
    const env = { ...process.env, OF_HOME: join(dir, 'home'), OF_PORT: '0', OF_UPDATE_AUTO: '0' };
    delete env.OF_SUPERVISED; delete env.OF_REPLACES_PID; delete env.LINEAR_API_KEY;
    const of = (...args) => spawnSync(process.execPath, ['--no-warnings', bin, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(of('init', '.').status, 0);
    const config = join(dir, 'outcome-factory.json'), cfg = JSON.parse(readFileSync(config, 'utf8'));
    delete cfg.adapters.agent; delete cfg.adapters.github; // nothing outside is called
    writeFileSync(config, JSON.stringify(cfg));
    assert.equal(of('status').status, 0);
    const path = join(dir, readdirSync(dir, { recursive: true }).find(f => f.endsWith('.db')));
    const db = open(path); breakRule(db); db.close();
    for (const cmd of ['tick', 'learn']) assert.doesNotMatch(of(cmd).stderr, /failed its integrity check/, cmd);
    assert.match(of('serve').stderr, /failed its integrity check/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const heldIn = folder => readdirSync(folder).filter(f => f.endsWith('.held'));

test('the copy of a damaged live file outlives a later passing copy, the refusal names it while it is newer, and it goes after 7 days', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), folder = `${path}.snapshots`;
    let db = open(path); fill(db); await db.snapshot(); await later(); db.kv('new-row', 'only-in-held'); db.close();
    const [good] = snapshots(path);
    damagePageMap(path);
    db = open(path); await snapshotPass(db); db.close();
    const [held] = heldIn(folder);
    assert.throws(() => open(path, { check: true }), e => e.message.includes(good) && e.message.includes(join(folder, held)) && /later rows/.test(e.message));
    // The owner restores the older snapshot, as the refusal says.
    for (const end of ['-wal', '-shm']) rmSync(`${path}${end}`, { force: true });
    copyFileSync(good, path);
    db = open(path, { check: true }); await later(); await db.snapshot();
    assert.deepEqual(heldIn(folder), [held]);
    breakRule(db); db.close();
    assert.throws(() => open(path, { check: true }), e => !e.message.includes('.held'), 'a later snapshot holds newer rows');
    db = open(path); mended(db);
    const old = held.replace(/^\d+/, String(Date.now() - 8 * 86_400_000).padStart(15, '0'));
    renameSync(join(folder, held), join(folder, old));
    await db.snapshot();
    assert.deepEqual(heldIn(folder), []);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a copy that is removed while it is made is never called good', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), folder = `${path}.snapshots`;
    const db = open(path); db.raw.exec('BEGIN'); fill(db, 40_000); db.raw.exec('COMMIT');
    const copy = db.snapshot();
    // Removed once the copy is whole (its size has stopped growing). On Linux SQLite may notice the missing file while it still
    // writes and say the database is read-only: any of the three faults shows the copy was found gone.
    let removed = false, size = 0;
    const timer = setInterval(() => {
      for (const f of readdirSync(folder)) if (f.endsWith('.part') && !removed) {
        const now = statSync(join(folder, f)).size;
        if (now > 25e6 && now === size) { rmSync(join(folder, f)); removed = true; }
        size = now;
      }
    }, 5);
    try { await assert.rejects(copy, /ENOENT|disk I\/O error|readonly database/); } finally { clearInterval(timer); }
    assert.ok(removed);
    assert.deepEqual(snapshots(path), []);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a copy with no schema version row is never called good', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    const db = open(path);
    db.raw.exec(`DELETE FROM meta WHERE key='version'`);
    await assert.rejects(db.snapshot(), /new snapshot holds no schema version/);
    assert.deepEqual(snapshots(path), []);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a half file that was written lately is left: another process may still make it', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), folder = `${path}.snapshots`;
    const db = open(path); await db.snapshot();
    const names = ['000000000000001-v1.db.part', '000000000000001-v1.db.gz.part'];
    for (const f of names) writeFileSync(join(folder, f), 'half');
    await db.snapshot();
    for (const f of names) assert.ok(existsSync(join(folder, f)), f);
    for (const f of names) aged(join(folder, f));
    await db.snapshot();
    for (const f of names) assert.ok(!existsSync(join(folder, f)), f);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a half file whose maker is gone is removed at once, one whose maker runs is left', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), folder = `${path}.snapshots`;
    const db = open(path); await db.snapshot();
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    const dead = [`000000000000001-v1.db.${gone}.part`, `000000000000001-v1.db.${gone}.part-journal`], live = `000000000000002-v1.db.${process.ppid}.part`;
    for (const f of [...dead, live]) writeFileSync(join(folder, f), 'half');
    await db.snapshot();
    for (const f of dead) assert.ok(!existsSync(join(folder, f)), f);
    assert.ok(existsSync(join(folder, live)));
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const source = pathToFileURL(join(root, 'src/db.mjs')).href;
const script = (dir, body) => { const f = join(dir, 'parent.mjs'); writeFileSync(f, `import { open, checkDamage } from ${JSON.stringify(source)};\n${body}`); return f; };

test('a stop of the engine takes its half file with it', () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), folder = `${path}.snapshots`;
    const f = script(dir, `import { readdirSync } from 'node:fs';
      const db = open(${JSON.stringify(path)});
      db.raw.exec('BEGIN'); for (let i = 0; i < 20000; i++) db.raw.prepare("INSERT INTO events (key,source,type,at,payload) VALUES (?,'test','note',1,?)").run('k' + i, 'x'.repeat(2000)); db.raw.exec('COMMIT');
      db.snapshot();
      setInterval(() => { if (readdirSync(${JSON.stringify(folder)}).some(f => f.endsWith('.part'))) { console.log('cut'); process.exit(0); } }, 1);`);
    assert.match(spawnSync(process.execPath, ['--no-warnings', f], { encoding: 'utf8', timeout: 60_000 }).stdout, /cut/);
    assert.deepEqual(readdirSync(folder), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A check that waits 5 s on a locked file: the child of a parent script, its pid printed by the parent.
async function lockedCheck(body, then) {
  const dir = tmp(), path = join(dir, 'other.db');
  const lock = new DatabaseSync(path); lock.exec('CREATE TABLE t (a); BEGIN EXCLUSIVE');
  const parent = spawn(process.execPath, ['--no-warnings', script(dir, body(JSON.stringify(path)))], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const pid = Number(await new Promise(ok => parent.stdout.once('data', d => ok(String(d)))));
    await then(parent);
    // A child whose parent is blocked stays in the process table as a zombie (state Z) until it is read: it has ended.
    const alive = () => /^[^Z]/.test(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
    for (const end = Date.now() + 2000; alive() && Date.now() < end;) await new Promise(ok => setTimeout(ok, 50));
    assert.equal(alive(), false, 'the child has ended');
  } finally { parent.kill('SIGKILL'); lock.exec('ROLLBACK'); lock.close(); rmSync(dir, { recursive: true, force: true }); }
}

test('the child ends when its parent is killed', () => lockedCheck(
  path => `checkDamage(${path}, { onChild: c => console.log(c.pid) }).catch(() => {});`,
  async parent => { await new Promise(ok => setTimeout(ok, 500)); parent.kill('SIGKILL'); }));

test('the child has a time limit of its own', () => lockedCheck(
  path => `checkDamage(${path}, { timeout: 500, onChild: c => { process.stdout.write(String(c.pid)); setImmediate(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000)); } }).catch(() => {});`,
  () => new Promise(ok => setTimeout(ok, 700))));

// ---- The check together with the stored files (src/blobs.mjs) ----

const png = i => Buffer.from([0x89, 0x50, 0x4e, 0x47, i, ...Buffer.alloc(200)]);
// A stored file whose row is emptied, so only the file holds its bytes.
async function emptied(db, i) { const hash = db.putBlob(png(i), 'image/png'); db.emptyRows(); await db.tidyFiles({ pause: 0 }); return hash; }
const linkOf = (path, hash) => filePath(join(`${path}.snapshots`, 'files'), hash);

test('with rows emptied the schema number is raised: a job and a command still skip the check, and a snapshot passes', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db');
    let db = open(path, { check: true }); fill(db); await emptied(db, 1);
    assert.ok(Number(db.meta('version')) > SCHEMA_VERSION);
    assert.match(await db.snapshot(), /\.db$/);
    db.raw.exec('DROP TABLE slot_counts'); db.close();
    db = open(path, { job: true });
    assert.equal(db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE name='slot_counts'`).get(), undefined, 'the job did no pass that the engine start did');
    db.close();
    damage(path);
    open(path, { job: true }).close();
    open(path).close();
    assert.throws(() => open(path, { check: true }), /failed its integrity check|cannot be read/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a snapshot gets its name only once its stored files are beside it, and one whose files cannot be kept leaves nothing', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), folder = `${path}.snapshots`;
    const db = open(path), hash = await emptied(db, 1);
    rmSync(join(folder, 'files'), { recursive: true });
    const seen = [], timer = setInterval(() => { for (const f of snapshots(path)) seen.push(existsSync(`${f}.files`) && existsSync(linkOf(path, hash))); }, 1);
    try { await db.snapshot(); await later(); } finally { clearInterval(timer); }
    const good = snapshots(path);
    assert.equal(good.length, 1);
    assert.ok(seen.every(Boolean));
    assert.equal(readFileSync(`${good[0]}.files`, 'utf8'), hash);
    rmSync(join(folder, 'files'), { recursive: true });
    writeFileSync(join(folder, 'files'), 'no folder');
    const before = readdirSync(folder);
    assert.equal(await snapshotPass(db), false);
    assert.match(alarm(db), /stored files of the new snapshot could not be kept/);
    assert.deepEqual(readdirSync(folder), before, 'no copy, no list and no half file');
    // A whole copy of a damaged file is kept all the same: it may hold the newest rows.
    db.close(); damagePageMap(path);
    const again = open(path); await snapshotPass(again);
    assert.match(alarm(again), /its stored files are not all beside it/);
    assert.equal(heldIn(folder).length, 1);
    assert.deepEqual(snapshots(path), good);
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a held copy keeps its stored files as long as it is kept, and restores with them', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), folder = `${path}.snapshots`;
    let db = open(path); fill(db); await db.snapshot(); await later();
    const hash = await emptied(db, 1); db.close();
    const [good] = snapshots(path);
    damagePageMap(path);
    db = open(path); await snapshotPass(db); db.close();
    const [held] = heldIn(folder);
    // The older snapshot is restored: nothing but the held copy names the file now.
    for (const end of ['-wal', '-shm']) rmSync(`${path}${end}`, { force: true });
    copyFileSync(good, path); rmSync(filesDir(path), { recursive: true });
    db = open(path, { check: true });
    for (let i = 0; i < 2; i++) { await emptied(db, 10 + i); await db.snapshot(); await later(); }
    assert.ok(existsSync(linkOf(path, hash)));
    const to = join(dir, 'back.db');
    restore(join(folder, held), to);
    const back = open(to);
    assert.deepEqual(Buffer.from(back.blob(hash).data), png(1));
    back.close();
    const old = held.replace(/^\d+/, String(Date.now() - 8 * 86_400_000).padStart(15, '0'));
    renameSync(join(folder, held), join(folder, old));
    await db.snapshot();
    assert.deepEqual(heldIn(folder), []);
    assert.equal(existsSync(linkOf(path, hash)), false, 'the file goes with the copy');
    assert.equal(existsSync(join(folder, held.replace(/held$/, 'files'))), false, 'and so does its list');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('no stored file is removed while a copy is being made', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), folder = `${path}.snapshots`;
    const db = open(path), hash = await emptied(db, 1);
    await db.snapshot();
    const extra = await emptied(db, 2); // no snapshot links it yet
    mkdirSync(dirname(linkOf(path, extra)), { recursive: true });
    copyFileSync(filePath(filesDir(path), extra), linkOf(path, extra)); // as the other copy links it, before its list is written
    db.raw.prepare('DELETE FROM blobs').run();
    const half = join(folder, `000000000000001-v1.db.${process.ppid}.part`); // the copy of another process that runs
    writeFileSync(half, 'half');
    assert.equal((await db.tidyFiles({ pause: 0 })).removed, 0);
    await db.snapshot();
    for (const h of [hash, extra]) assert.ok(existsSync(filePath(filesDir(path), h)) && existsSync(linkOf(path, h)));
    rmSync(half);
    assert.equal((await db.tidyFiles({ pause: 0 })).removed, 2);
    await db.snapshot();
    assert.equal(existsSync(linkOf(path, extra)), false);
    assert.ok(existsSync(linkOf(path, hash)), 'an older snapshot names it');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the second folder gets a copy with its files, never one that is still being made', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), away = join(dir, 'away');
    const db = open(path, { copyTo: away, pack: true }), hash = await emptied(db, 1);
    await db.snapshot(); await later();
    await db.snapshot(); // the first is still being packed and copied
    await db.packed;
    assert.deepEqual(readdirSync(away).filter(f => /\.db(\.gz)?$/.test(f)).sort(), snapshots(path).map(f => f.slice(f.lastIndexOf('/') + 1)).sort());
    assert.deepEqual(readdirSync(away).filter(f => f.includes('.part')), []);
    assert.ok(existsSync(filePath(join(away, 'files'), hash)));
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the second folder looks at each stored file once a pass, and lets the event loop run in between', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), folder = `${path}.snapshots`, stored = join(folder, 'files');
    const db = open(path, { copyTo: join(dir, 'away'), pack: true });
    for (let i = 0; i < 3; i++) { await db.snapshot(); await later(); }
    await db.packed;
    const names = Array.from({ length: 1000 }, (_, i) => createHash('sha256').update(String(i)).digest('hex'));
    for (const h of names) { mkdirSync(dirname(filePath(stored, h)), { recursive: true }); writeFileSync(filePath(stored, h), 'x'); }
    for (const f of snapshots(path)) writeFileSync(`${f.replace(/\.gz$/, '')}.files`, names.join('\n'));
    await db.snapshot(); await db.packed; // the second folder has them all now
    const looks = new Map(), turns = new Map(), real = fs.existsSync;
    let turn = 0, on = true;
    const next = () => { turn++; if (on) setImmediate(next); };
    next();
    const watched = mock.method(fs, 'existsSync', p => {
      if (String(p).startsWith(stored + '/')) { looks.set(p, (looks.get(p) ?? 0) + 1); turns.set(turn, (turns.get(turn) ?? 0) + 1); }
      return real(p);
    });
    syncBuiltinESMExports();
    try { await db.snapshot(); await db.packed; } finally { on = false; watched.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(looks.size, names.length);
    assert.equal(Math.max(...looks.values()), 1, 'once for all the copies that name it');
    assert.ok(Math.max(...turns.values()) <= 300, `at most a few hundred in one turn: ${Math.max(...turns.values())}`);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a check with no free file handle says that it could not start, and leaves no listener', () => {
  if (process.platform === 'win32') return;
  const dir = tmp();
  try {
    const script = `import { openSync, closeSync } from 'node:fs';
      import { checkDamage } from ${JSON.stringify(pathToFileURL(join(root, 'src/db.mjs')).href)};
      const said = { uncaught: [] }, held = [];
      process.on('uncaughtException', e => said.uncaught.push(e.message));
      const before = process.listenerCount('exit');
      try { for (;;) held.push(openSync('/dev/null', 'r')); } catch {}
      try { await checkDamage('/none'); } catch (e) { said.message = e.message; said.code = e.code; }
      await new Promise(ok => setTimeout(ok, 50));
      held.forEach(closeSync);
      said.left = process.listenerCount('exit') - before;
      console.log(JSON.stringify(said));`;
    const r = spawnSync('/bin/sh', ['-c', 'ulimit -n 100; exec "$0" --no-warnings --input-type=module -e "$1"', process.execPath, script], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
    const said = JSON.parse(r.stdout || '{}');
    assert.match(said.message ?? r.stderr, /the damage check of \/none could not start: .*EMFILE/);
    assert.deepEqual([said.code, said.uncaught, said.left], ['EMFILE', [], 0]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a script that awaits a check that could not start ends by itself', () => {
  if (process.platform === 'win32') return;
  const dir = tmp();
  try {
    const script = `import { openSync } from 'node:fs';
      import { checkDamage } from ${JSON.stringify(pathToFileURL(join(root, 'src/db.mjs')).href)};
      try { for (;;) openSync('/dev/null', 'r'); } catch {}
      await checkDamage('/none').catch(() => {});`;
    const r = spawnSync('/bin/sh', ['-c', 'ulimit -n 100; exec "$0" --no-warnings --input-type=module -e "$1"', process.execPath, script], { cwd: dir, encoding: 'utf8', timeout: 5000 });
    assert.equal(r.error, undefined, 'the script ended within 5 seconds');
    assert.equal(r.status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a half copy dated in the future does not hold the clean-up', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), folder = `${path}.snapshots`;
    const db = open(path); await emptied(db, 1);
    db.raw.prepare('DELETE FROM blobs').run();
    const half = join(folder, `000000000000001-v1.db.${process.ppid}.part`), ahead = Date.now() / 1000 + 86_400;
    writeFileSync(half, 'half'); utimesSync(half, ahead, ahead);
    assert.equal((await db.tidyFiles({ pause: 0 })).removed, 1);
    await db.snapshot();
    assert.equal(existsSync(half), false);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a second copy that fails after packing raises the alarm, which stands until a second copy works', async () => {
  const dir = tmp();
  try {
    const path = join(dir, 'work.db'), away = join(dir, 'away');
    writeFileSync(away, 'no folder');
    const db = open(path, { copyTo: away, pack: true, log: () => {} });
    const pass = async () => { assert.equal(await snapshotPass(db), true); const between = alarm(db); await db.packed; await later(); return between; };
    await pass();
    assert.match(alarm(db), /the second copy in .*away failed/);
    assert.match(await pass(), /the second copy/, 'a good snapshot does not clear it');
    assert.equal(db.alarms().find(a => a.key === 'engine:snapshot').recovered_at, null);
    assert.equal(snapshots(path).length, 2, 'the copies beside the database stay');
    rmSync(away);
    await pass();
    assert.equal(alarm(db), undefined);
    assert.equal(snapshots(path).length, readdirSync(away).filter(f => f.endsWith('.db.gz')).length);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
