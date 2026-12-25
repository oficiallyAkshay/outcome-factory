// The damage check of the work database: at the engine start and on each snapshot, not in a job process or a command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { open, snapshots, checkDamage } from '../src/db.mjs';
import { snapshotPass } from '../src/engine-alarm.mjs';

const bin = join(dirname(fileURLToPath(import.meta.url)), '../bin/of.mjs');
const tmp = () => mkdtempSync(join(tmpdir(), 'of-check-'));
const MARK = 'page-to-damage';
const fill = db => { for (let i = 0; i < 200; i++) db.raw.prepare(`INSERT INTO events (key,source,type,at,payload) VALUES (?,'test','note',?,?)`).run(`k${i}`, i, JSON.stringify({ text: `${MARK} ${'x'.repeat(600)}` })); };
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
    let turned = false;
    setImmediate(() => { turned = true; });
    assert.equal(await checkDamage(path), null);
    assert.equal(turned, true);
    await assert.rejects(checkDamage(join(dir, 'not-there.db')), /did not end/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
