// The bytes of the blobs table as files beside the database (src/blobs.mjs): the move, a stop in the middle of it, an older release
// beside this one and after it, snapshots, the second copy, restore and clean-up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { open, snapshots, restore, SCHEMA_VERSION } from '../src/db.mjs';
import { filesDir, filePath } from '../src/blobs.mjs';
import { claim, lock, release } from '../src/claim.mjs';

const DAY = 86_400_000;
const sha = d => createHash('sha256').update(d).digest('hex');
const text = i => `prompt ${i} `.repeat(50); // stored gzipped
const picture = i => Buffer.from([0x89, 0x50, 0x4e, 0x47, i & 255, i >> 8, ...Buffer.alloc(200)]);
function board(t) {
  const dir = mkdtempSync(join(tmpdir(), 'of-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, 'work.db') };
}
const fileOf = (path, hash) => filePath(filesDir(path), hash);
const held = (db, hash) => db.raw.prepare('SELECT octet_length(data) n, typeof(data) t FROM blobs WHERE hash=?').get(hash);
// What a release from before stored files does to read a blob: the row's data, gunzipped when it starts with the gzip mark.
function oldRead(path, hash) {
  const raw = new DatabaseSync(path, { readOnly: true });
  try {
    const b = raw.prepare('SELECT type, data FROM blobs WHERE hash=?').get(hash);
    if (b.type.startsWith('text/') && b.data[0] === 0x1f && b.data[1] === 0x8b) b.data = gunzipSync(b.data);
    return b.data;
  } finally { raw.close(); }
}
// Every kind of row the engine writes: gzipped text, short text kept as text, JSON kept as text, and bytes.
function seed(db, n = 3) {
  const all = [];
  for (let i = 0; i < n; i++) all.push([db.putBlob(text(i), 'text/plain'), text(i)], [db.putBlob(`[${i}]`, 'text/plain'), `[${i}]`],
    [db.putBlob(`{"runbook":${i}}`, 'application/json'), `{"runbook":${i}}`], [db.putBlob(picture(i), 'image/png'), picture(i)]);
  return all;
}
const readsAll = (read, all) => { for (const [hash, want] of all) assert.deepEqual(Buffer.from(read(hash)), Buffer.from(want), hash); };
// The rows as an older release wrote them: no files.
function oldRows(path, all) { rmSync(filesDir(path), { recursive: true, force: true }); return all; }

test('a new blob is a file named by its hash, in folders only the user opens, and the row keeps its bytes by default', t => {
  const { path } = board(t), db = open(path);
  const all = seed(db);
  for (const [hash, want] of all) {
    assert.ok(existsSync(fileOf(path, hash)));
    assert.ok(held(db, hash).n > 0);
    assert.deepEqual(Buffer.from(oldRead(path, hash)), Buffer.from(want));
  }
  if (process.platform !== 'win32') {
    const [hash] = all[0], mode = p => statSync(p).mode & 0o777;
    assert.equal(mode(filesDir(path)), 0o700);
    assert.equal(mode(dirname(fileOf(path, hash))), 0o700);
    assert.equal(mode(fileOf(path, hash)), 0o600);
  }
  assert.equal(db.putBlob(text(0), 'text/plain'), all[0][0], 'the same content written twice');
  assert.equal(db.putBlob(picture(0), 'image/png'), all[3][0]);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM blobs').get().n, all.length);
  readsAll(h => db.blob(h).data, all);
  db.close();
});

test('with rows emptied, a read gives what it gave before, and a re-written blob mends a damaged file', t => {
  const { path } = board(t), db = open(path);
  const all = seed(db);
  const before = all.map(([h]) => db.blob(h).data);
  db.emptyRows();
  return db.tidyFiles({ pause: 0 }).then(done => {
    assert.equal(done.emptied, all.length);
    all.forEach(([hash], i) => {
      assert.equal(held(db, hash).n, 0);
      const now = db.blob(hash).data;
      assert.equal(typeof now, typeof before[i], 'a text stays a text');
      assert.deepEqual(Buffer.from(now), Buffer.from(before[i]));
    });
    const fresh = db.putBlob(text(99), 'text/plain');
    assert.equal(held(db, fresh).n, 0, 'a new blob goes to its file only');
    assert.equal(String(db.blob(fresh).data), text(99));
    writeFileSync(fileOf(path, fresh), 'damaged');
    db.putBlob(text(99), 'text/plain');
    assert.equal(String(db.blob(fresh).data), text(99));
    db.close();
  });
});

test('the move writes the files of old rows and empties a row only after its file read back as its hash', async t => {
  const { path } = board(t), db = open(path);
  const all = oldRows(path, seed(db, 20));
  const bad = sha('something else');
  db.raw.prepare('INSERT INTO blobs (hash,type,data,at) VALUES (?,?,?,?)').run(bad, 'image/png', picture(77), 1);
  db.raw.prepare('INSERT INTO blobs (hash,type,data,at) VALUES (?,?,?,?)').run('old', 'text/plain', 'an old prompt', 1);
  const first = await db.tidyFiles({ batch: 7, pause: 0 });
  assert.equal(first.written, all.length);
  assert.equal(first.emptied, 0, 'kept by default');
  assert.equal(first.bad, 1, 'bytes that are not what the hash names get no file');
  for (const [hash] of all) assert.ok(existsSync(fileOf(path, hash)) && held(db, hash).n > 0);
  writeFileSync(fileOf(path, all[1][0]), 'damaged'); // as a disk would
  db.emptyRows();
  const second = await db.tidyFiles({ batch: 7, pause: 0 });
  assert.equal(second.emptied, all.length);
  assert.equal(second.written, 1, 'the damaged file was written again before its row let go');
  assert.equal(second.bad, 1);
  assert.ok(held(db, bad).n > 0, 'bytes that are not what the hash names stay in the row');
  assert.equal(String(db.blob('old').data), 'an old prompt', 'a row not named by a hash is left alone');
  readsAll(h => db.blob(h).data, all);
  db.close();
});

test('a missing or damaged file: the row serves it, else the snapshot folder, else a clear error and an alarm', async t => {
  const { path } = board(t), db = open(path);
  const hash = db.putBlob(picture(1), 'image/png'), other = db.putBlob(text(1), 'text/plain');
  writeFileSync(fileOf(path, hash), 'damaged'); unlinkSync(fileOf(path, other));
  assert.deepEqual(Buffer.from(db.blob(hash).data), picture(1));
  assert.equal(String(db.blob(other).data), text(1));
  db.emptyRows(); await db.tidyFiles({ pause: 0 });
  await db.snapshot();
  unlinkSync(fileOf(path, hash));
  assert.deepEqual(Buffer.from(db.blob(hash).data), picture(1), 'from the snapshot folder');
  assert.ok(existsSync(fileOf(path, hash)), 'and put back');
  rmSync(filesDir(path), { recursive: true }); rmSync(`${path}.snapshots`, { recursive: true });
  assert.throws(() => db.blob(hash), e => e.status === 500 && e.message.includes(hash) && !e.message.includes(path));
  assert.match(db.alarms().map(a => a.text).join('\n'), new RegExp(hash));
  assert.throws(() => db.tx(() => db.blob(other)), /missing or damaged/);
  await new Promise(ok => setImmediate(ok));
  assert.match(db.alarms().map(a => a.text).join('\n'), new RegExp(other), 'the alarm outlives the transaction that rolled back');
  db.close();
});

test('no file is written inside a transaction: the row keeps the bytes and the next pass moves them; a job writes its file first', async t => {
  const { path } = board(t), db = open(path);
  db.emptyRows();
  const hash = db.tx(() => { const h = db.putBlob(picture(5), 'image/png'); assert.equal(existsSync(fileOf(path, h)), false); return h; });
  assert.ok(held(db, hash).n > 0);
  assert.equal((await db.tidyFiles({ pause: 0 })).emptied, 1);
  assert.equal(held(db, hash).n, 0);
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  db.startRun({ id: 'r', ticket: 'T-1', job: 'build', runbook: { id: 'x', steps: [] } });
  const job = db.forRun('r', db.run('r').epoch);
  const made = job.putBlob(picture(6), 'image/png');
  job.recordInputs('r', 'a', { command: text(6) });
  for (const h of [made, db.runInputs('r')[0].hash, db.run('r').runbook_hash]) {
    assert.equal(held(db, h).n, 0);
    assert.ok(existsSync(fileOf(path, h)));
  }
  assert.deepEqual(db.runbookOf('r'), { id: 'x', steps: [] });
  assert.equal(job.tidyFiles, undefined, 'a job has no hand on the pass');
  db.close();
});

test('a move killed in the middle loses nothing, and the next pass finishes it', async t => {
  const { dir, path } = board(t), first = open(path);
  const all = oldRows(path, seed(first, 100));
  first.emptyRows(); first.close();
  const child = join(dir, 'mover.mjs');
  writeFileSync(child, `import { open } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../src/db.mjs', import.meta.url))).href)};
const db = open(${JSON.stringify(path)});
setInterval(() => { const s = db.filesStatus(); if (s.inDatabase < s.rows) process.stdout.write('moving\\n'); }, 1);
await db.tidyFiles({ batch: 1, pause: 5 });
process.stdout.write('done\\n');`);
  const mover = spawn(process.execPath, ['--no-warnings', child], { stdio: ['ignore', 'pipe', 'inherit'] });
  const said = await new Promise(ok => mover.stdout.once('data', d => ok(String(d))));
  const gone = new Promise(ok => mover.once('exit', ok));
  mover.kill('SIGKILL'); await gone;
  assert.match(said, /^moving/);
  const db = open(path), mid = db.filesStatus();
  assert.ok(mid.inDatabase > 0 && mid.inDatabase < mid.rows, `killed with ${mid.inDatabase} of ${mid.rows} left`);
  readsAll(h => db.blob(h).data, all);
  await db.tidyFiles({ pause: 0 });
  assert.equal(db.filesStatus().inDatabase, 0);
  readsAll(h => db.blob(h).data, all);
  db.close();
});

test('an older release beside this one and after it reads everything while rows are kept, and after files keep', async t => {
  const { path } = board(t), db = open(path);
  const all = seed(db);
  await db.tidyFiles({ pause: 0 });
  readsAll(h => oldRead(path, h), all);
  // The older release writes rows only, and deletes rows without knowing of files.
  const old = new DatabaseSync(path);
  const theirs = sha(picture(9));
  old.prepare('INSERT OR IGNORE INTO blobs (hash,type,data,at) VALUES (?,?,?,?)').run(theirs, 'image/png', picture(9), 1);
  assert.deepEqual(Buffer.from(db.blob(theirs).data), picture(9));
  old.prepare('DELETE FROM blobs WHERE hash=?').run(all[3][0]); old.close();
  assert.equal((await db.tidyFiles({ pause: 0 })).removed, 1);
  assert.equal(existsSync(fileOf(path, all[3][0])), false);
  all.splice(3, 1);
  // Rows emptied, then the way back.
  db.emptyRows(); await db.tidyFiles({ pause: 0 });
  assert.equal(oldRead(path, all[0][0]).length, 0, 'an older release cannot read an emptied row');
  assert.deepEqual(db.keepRows(), { filled: all.length + 1, lost: 0 });
  readsAll(h => oldRead(path, h), all);
  for (const [hash, want] of all) assert.equal(typeof oldRead(path, hash) === 'string', typeof want === 'string' && want.length < 100, 'each row has the type it had');
  assert.equal((await db.tidyFiles({ pause: 0 })).emptied, 0);
  db.close();
});

test('a snapshot links the files its emptied rows need, keeps them after clean-up, restores them, and the second place holds them too', async t => {
  let now = 0;
  const { dir, path } = board(t), away = join(dir, 'away');
  const db = open(path, { copyTo: away, now: () => now });
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  db.startRun({ id: 'r', ticket: 'T-1', job: 'build' });
  db.recordInputs('r', 'a', { command: text(1) });
  const [{ hash }] = db.runInputs('r');
  db.moveRun('r', ['running'], 'done');
  db.emptyRows(); await db.tidyFiles({ pause: 0 });
  const linked = filePath(join(`${path}.snapshots`, 'files'), hash);
  assert.ok(existsSync(linked), 'linked as the row was emptied, before any snapshot');
  await db.snapshot();
  assert.equal(statSync(linked).ino, statSync(fileOf(path, hash)).ino, 'a hard link, not a copy');
  const second = filePath(join(away, 'files'), hash), written = () => { const s = statSync(second); return [s.ino, s.mtimeMs]; };
  const once = written();
  await db.snapshot();
  assert.deepEqual(written(), once, 'nothing is copied twice, on the same disk too');
  writeFileSync(`${fileOf(path, hash)}`, 'damaged');
  await db.snapshot();
  assert.deepEqual(written(), once, 'a damaged file never takes the place of a good copy');
  assert.equal(String(db.blob(hash).data), text(1), 'damaged in place, so the link too: it is taken from the second place');
  await db.snapshot();
  assert.deepEqual(readFileSync(linked), readFileSync(fileOf(path, hash)), 'the next snapshot links the mended file');
  now = 15 * DAY;
  assert.equal(await db.pruneRunInputs(), 1);
  assert.equal((await db.tidyFiles({ pause: 0 })).removed, 1);
  assert.equal(existsSync(fileOf(path, hash)), false);
  assert.ok(existsSync(linked), 'the snapshot still needs it');
  const before = snapshots(path)[0];
  for (let i = 0; i < 3; i++) { await db.snapshot(); await new Promise(ok => setTimeout(ok, 3)); }
  assert.ok(existsSync(linked), 'while the copy that names it is kept');
  for (const from of [before, join(away, before.slice(before.lastIndexOf('/') + 1))]) {
    const to = join(mkdtempSync(join(dir, 'back-')), 'work.db');
    restore(from, to);
    assert.ok(existsSync(filePath(filesDir(to), hash)));
    const back = open(to);
    assert.equal(String(back.blob(hash).data), text(1));
    back.close();
  }
  for (let i = 0; i < 6; i++) { await db.snapshot(); await new Promise(ok => setTimeout(ok, 3)); }
  assert.ok(!snapshots(path).includes(before));
  // Still the newest copy of its day, or gone: the file goes exactly when no kept copy names it.
  const named = folder => readdirSync(folder).filter(f => f.endsWith('.db.files')).some(f => readFileSync(join(folder, f), 'utf8').includes(hash));
  for (const folder of [`${path}.snapshots`, away]) assert.equal(existsSync(filePath(join(folder, 'files'), hash)), named(folder), folder);
  db.close();
});

test('a snapshot the engine packs covers the second place off the loop, and restores from the packed copy', async t => {
  const { dir, path } = board(t), away = join(dir, 'away');
  const db = open(path, { copyTo: away, pack: true });
  const all = seed(db);
  db.emptyRows(); await db.tidyFiles({ pause: 0 });
  await db.snapshot(); await db.packed;
  const [copy] = snapshots(path);
  const to = join(mkdtempSync(join(dir, 'back-')), 'work.db');
  restore(join(away, copy.slice(copy.lastIndexOf('/') + 1)), to);
  const back = open(to);
  readsAll(h => back.blob(h).data, all);
  back.close(); db.close();
});

test('the refusal of a broken database names the copy, the files folder and the second place', async t => {
  const { dir, path } = board(t), away = join(dir, 'away');
  const db = open(path, { copyTo: away });
  seed(db, 1); db.emptyRows(); await db.tidyFiles({ pause: 0 });
  await db.snapshot(); db.close();
  rmSync(path); rmSync(`${path}-wal`, { force: true }); rmSync(`${path}-shm`, { force: true });
  assert.throws(() => open(path, { copyTo: away }), e =>
    [snapshots(path)[0], join(`${path}.snapshots`, 'files'), filesDir(path), away, join(away, 'files')].every(p => e.message.includes(p)));
});

test('a second database in the same folder never removes a file of the first', async t => {
  let now = 0;
  const { dir, path } = board(t), db = open(path, { now: () => now });
  const hash = db.putBlob(picture(2), 'image/png');
  const second = open(join(dir, 'other.db'));
  second.putBlob(picture(2), 'image/png');
  second.raw.prepare('DELETE FROM blobs').run();
  await second.tidyFiles({ pause: 0 });
  assert.ok(existsSync(fileOf(path, hash)));
  second.close(); db.close();
});

test('the update check\'s copy reads the live files, and writes no snapshot links of its own', async t => {
  const { dir, path } = board(t), db = open(path);
  const all = seed(db);
  db.emptyRows(); await db.tidyFiles({ pause: 0 });
  const copy = join(mkdtempSync(join(dir, 'probe-')), 'work.db');
  const script = /const COPY_DB = `([\s\S]*?)`;/.exec(readFileSync(new URL('../src/update.mjs', import.meta.url), 'utf8'))[1];
  execFileSync(process.execPath, ['--no-warnings', '-e', script, path, copy]);
  const probe = open(copy);
  readsAll(h => probe.blob(h).data, all);
  await probe.snapshot();
  assert.equal(existsSync(join(`${copy}.snapshots`, 'files')), false);
  probe.close(); db.close();
});

test('files: the command shows, empties, fills back and shrinks', t => {
  const { dir, path } = board(t), db = open(path);
  for (let i = 0; i < 30; i++) db.putBlob(Buffer.concat([picture(i), Buffer.alloc(20_000, i)]), 'image/png');
  db.close();
  const config = join(dir, 'outcome-factory.json');
  writeFileSync(config, JSON.stringify({ db: 'work.db', lanes: [{ id: 'main', catchAll: true, slots: 1 }], port: 1 }));
  mkdirSync(join(dir, 'home'));
  const of = (...a) => execFileSync(process.execPath, ['--no-warnings', fileURLToPath(new URL('../bin/of.mjs', import.meta.url)), 'files', ...a, '--config', config],
    { encoding: 'utf8', env: { ...process.env, HOME: join(dir, 'home'), OF_HOME: join(dir, 'home'), OF_PORT: '' } });
  assert.match(of(), /30 stored files .* 30 still hold 1 MB .* kept/);
  assert.match(of('empty'), /30 emptied/);
  assert.match(of('shrink'), /went from/);
  assert.match(of(), /0 still hold 0 MB .* emptied/);
  assert.match(of('keep'), /30 filled again, 0 with no file/);
  assert.match(of(), /30 still hold/);
});

const alarmText = db => db.alarms().map(a => a.text).join('\n');
const version = db => Number(db.raw.prepare(`SELECT value FROM meta WHERE key='version'`).get().value);
const runbook = { id: 'x', steps: Array.from({ length: 20 }, (_, i) => ({ id: `step-${i}`, kind: 'agent' })) };

test('one content stored as JSON and as text survives files empty and files keep, and a garbled row is repaired', async t => {
  const { path } = board(t), db = open(path);
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  db.startRun({ id: 'r', ticket: 'T-1', job: 'build', runbook });
  const hash = db.run('r').runbook_hash, json = JSON.stringify(runbook);
  rmSync(filesDir(path), { recursive: true }); // the row is older than stored files
  db.recordInputs('r', 'a', { runbook: json }); // the same content as text, whose file is gzipped
  db.emptyRows(); await db.tidyFiles({ pause: 0 });
  assert.deepEqual(db.runbookOf('r'), runbook);
  assert.deepEqual(db.keepRows(), { filled: 1, lost: 0 });
  assert.equal(oldRead(path, hash), json);
  assert.deepEqual(db.runbookOf('r'), runbook);
  // A row filled with the file's gzip bytes as text: a read and the pass each mend it from the file.
  const garble = () => db.raw.prepare('UPDATE blobs SET data=CAST(?1 AS TEXT) WHERE hash=?2').run(readFileSync(fileOf(path, hash)), hash);
  garble();
  assert.equal(db.blob(hash).data, json);
  assert.equal(oldRead(path, hash), json, 'mended by the read');
  garble();
  await db.tidyFiles({ pause: 0 });
  assert.equal(oldRead(path, hash), json, 'mended by the pass');
  db.close();
});

test('a handle opened as a job opens it finds the second copy', async t => {
  const { dir, path } = board(t), away = join(dir, 'away');
  const db = open(path, { copyTo: away });
  const hash = db.putBlob(picture(3), 'image/png');
  db.emptyRows(); await db.tidyFiles({ pause: 0 });
  await db.snapshot();
  writeFileSync(fileOf(path, hash), 'cut'); // in place, so the snapshot's link is cut too
  const job = open(path);
  assert.deepEqual(Buffer.from(job.blob(hash).data), picture(3));
  job.close(); db.close();
});

test('the pass finds a damaged file of an emptied row, and a snapshot mends a missing one or raises the alarm', async t => {
  const { dir, path } = board(t), away = join(dir, 'away');
  const db = open(path, { copyTo: away });
  const hash = db.putBlob(picture(4), 'image/png'), other = db.putBlob(picture(8), 'image/png');
  db.emptyRows(); await db.tidyFiles({ pause: 0 });
  await db.snapshot();
  const gone = h => { unlinkSync(fileOf(path, h)); unlinkSync(filePath(join(`${path}.snapshots`, 'files'), h)); };
  gone(hash);
  await db.snapshot();
  assert.ok(existsSync(fileOf(path, hash)) && existsSync(filePath(join(`${path}.snapshots`, 'files'), hash)), 'mended from the second copy');
  gone(other); rmSync(filePath(join(away, 'files'), other));
  await db.snapshot();
  assert.match(alarmText(db), new RegExp(other), 'a copy that lacks a file is not listed as whole without a word');
  rmSync(`${path}.snapshots`, { recursive: true }); rmSync(away, { recursive: true });
  writeFileSync(fileOf(path, hash), 'cut');
  assert.equal((await db.tidyFiles({ pause: 0 })).lost, 2);
  assert.match(alarmText(db), new RegExp(hash));
  db.close();
});

test('the move writes nothing without the free disk it needs, and goes on once there is room', async t => {
  const { path } = board(t), db = open(path);
  const all = oldRows(path, seed(db, 3));
  const full = await db.tidyFiles({ pause: 0, reserve: 1000, free: () => 1000 });
  assert.equal(full.written, 0);
  assert.equal(full.full, true);
  assert.match(alarmText(db), /free disk/);
  assert.equal((await db.tidyFiles({ pause: 0 })).written, all.length);
  assert.doesNotMatch(alarmText(db), /free disk/);
  db.close();
});

test('emptied rows carry a mark that older releases refuse, and files empty waits for their jobs and engine', async t => {
  const { path } = board(t), db = open(path);
  seed(db, 1);
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  db.startRun({ id: 'r', ticket: 'T-1', job: 'build' });
  db.raw.prepare(`UPDATE runs SET job_pid=4242 WHERE id='r'`).run(); // as an older release records its job
  assert.throws(() => db.emptyRows(), /older release/);
  db.setJob('r', 4343);
  assert.throws(() => db.emptyRows({ engine: 99 }), /older release/, 'a serving engine that knows no stored files');
  assert.equal(version(db), SCHEMA_VERSION);
  db.emptyRows();
  assert.ok(version(db) > SCHEMA_VERSION + 100, 'above the number of any release');
  await db.tidyFiles({ pause: 0 });
  db.close();
  const again = open(path);
  assert.ok(version(again) > SCHEMA_VERSION + 100);
  again.keepRows();
  assert.equal(version(again), SCHEMA_VERSION);
  again.close();
});

test('only the serving engine says that it reads stored files', t => {
  const { path } = board(t);
  open(path, { pack: true, check: true }).close(); // serve
  const db = open(path);
  assert.equal(db.meta('files_engine'), String(process.pid));
  db.meta('files_engine', '99');
  open(path, { pack: true }).close(); // tick and learn
  open(path, { copyTo: join(dirname(path), 'away') }).close(); // files
  assert.equal(db.meta('files_engine'), '99');
  db.close();
});

test('files empty refuses while an engine lives and does not answer', t => {
  const { dir } = board(t), home = join(dir, 'home');
  const env = { ...process.env, OF_HOME: home, OF_PORT: '0' };
  delete env.OF_CONFIG;
  const of = (...args) => spawnSync(process.execPath, ['--no-warnings', fileURLToPath(new URL('../bin/of.mjs', import.meta.url)), ...args], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(of('init', '.').status, 0);
  const refused = () => {
    const r = of('files', 'empty');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, new RegExp(`pid ${process.pid}\\) runs but does not answer`));
    assert.match(of('files').stdout, /rows are kept/);
  };
  claim({ home, port: 1, version: '1' }); refused(); release({ home }); // it hangs
  assert.ok(lock({ home })); refused(); release({ home }); // it still boots
  const r = of('files', 'empty');
  assert.equal(r.status, 0, r.stderr);
  assert.match(of('files').stdout, /rows are emptied/);
});
