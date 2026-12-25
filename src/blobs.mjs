// The bytes of the blobs table, kept as files beside the database: `files/<first 2 of the hash>/<hash>`, folders 0700 and files 0600.
// A file holds the stored form (a text may be gzipped); the hash is of the content. A file is written whole (a temp file, fsync,
// rename) before a row may point to it, and it is never changed in place, so a hard link of it stays what it was.
//
// The row's `data` column stays. By default it keeps its bytes too, so a release before this one, running beside this one during an
// update or after a rollback, reads every blob. With meta `blob_rows` = 'drop' (`files empty`) a row whose file was read back and
// matched is emptied, to an empty value of the type it had; `files keep` puts the bytes back.
import { closeSync, copyFileSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { copyFile, open as openFile, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { httpError } from './http-error.mjs';

const sha = b => createHash('sha256').update(b).digest('hex');
const EMPTY = sha('');
export const isHash = h => /^[0-9a-f]{64}$/.test(h);
export const filesDir = db => join(dirname(db), 'files');
export const filePath = (dir, hash) => join(dir, hash.slice(0, 2), hash);
const tmpOf = to => `${to}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;

// The content of a stored form, when it is the content the hash names; else null.
export function contentOf(hash, stored) {
  if (sha(stored) === hash) return stored;
  if (stored[0] !== 0x1f || stored[1] !== 0x8b) return null;
  try { const raw = gunzipSync(stored); return sha(raw) === hash ? raw : null; } catch { return null; }
}
const checked = (hash, stored) => { const data = contentOf(hash, stored); return data && { stored, data }; };
// A stored file as { stored, data }; null when it is missing, unreadable or not what its name says.
export function readStored(dir, hash) {
  try { return checked(hash, readFileSync(filePath(dir, hash))); } catch { return null; }
}
const readStoredAsync = async (dir, hash) => { try { return checked(hash, await readFile(filePath(dir, hash))); } catch { return null; } };

// A folder's own entry is durable only once the folder is synced; Windows opens no folder, and needs none.
function syncPath(p) {
  let fd;
  try { fd = openSync(p, 'r'); fsyncSync(fd); } catch (e) { if (process.platform !== 'win32') throw e; } finally { if (fd !== undefined) closeSync(fd); }
}
async function syncPathAsync(p) {
  let f;
  try { f = await openFile(p, 'r'); await f.sync(); } catch (e) { if (process.platform !== 'win32') throw e; } finally { await f?.close(); }
}
function makeDir(dir) { if (mkdirSync(dir, { recursive: true, mode: 0o700 })) syncPath(dirname(dir)); }
export function writeStored(dir, hash, stored) {
  const to = filePath(dir, hash), tmp = tmpOf(to);
  makeDir(dir); makeDir(dirname(to));
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeFileSync(fd, stored); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, to);
  } finally { rmSync(tmp, { force: true }); }
  syncPath(dirname(to));
}
async function writeStoredAsync(dir, hash, stored) {
  const to = filePath(dir, hash), tmp = tmpOf(to);
  makeDir(dir); makeDir(dirname(to));
  try {
    const f = await openFile(tmp, 'wx', 0o600);
    try { await f.writeFile(stored); await f.sync(); } finally { await f.close(); }
    await rename(tmp, to);
  } finally { await rm(tmp, { force: true }); }
  await syncPathAsync(dirname(to));
}

// ---- The store of one open database ----

// `select` reads a row { hash, type, data }; `tx` is the database's write transaction and `inTx` whether one is open: no file is
// written inside one. `lost` raises the alarm of a stored file that no place holds.
export function blobStore(db, { path, copyTo, now, select, tx, inTx, log, lost }) {
  const disk = path !== ':memory:', dir = disk ? filesDir(path) : null;
  const q = sql => { let p; return () => (p ??= db.prepare(sql)); };
  const has = q('SELECT 1 FROM blobs WHERE hash=?'), insert = q('INSERT OR IGNORE INTO blobs (hash,type,data,at) VALUES (?,?,?,?)');
  const bytes = q('SELECT type, data FROM blobs WHERE hash=?'), mode = q(`SELECT value FROM meta WHERE key='blob_rows'`);
  const empty = q(`UPDATE blobs SET data=CASE typeof(data) WHEN 'text' THEN '' ELSE x'' END WHERE hash=?`);
  const dropping = () => mode().get()?.value === 'drop';
  // Where else a file may be: the snapshot folder beside the database, the second copy's folder, and, for the update check's copy,
  // the live folder (src/update.mjs). A hard link shares the file it links, so only the second copy survives a file damaged in place.
  const spares = () => [join(`${path}.snapshots`, 'files'), copyTo && join(copyTo, 'files'), db.prepare(`SELECT value FROM meta WHERE key='files_from'`).get()?.value].filter(Boolean);
  // Only the database that made the folder removes files from it: a second database in one folder never takes the first one's files.
  const ownerFile = disk ? join(dir, 'owner') : null;
  const owns = () => { try { return readFileSync(ownerFile, 'utf8') === basename(path); } catch { return false; } };
  const claim = () => { makeDir(dir); try { writeFileSync(ownerFile, basename(path), { flag: 'wx', mode: 0o600 }); } catch (e) { if (e.code !== 'EEXIST') throw e; } };
  // A write that fails (a full disk) loses nothing: the row then keeps its bytes.
  const tryWrite = (hash, stored) => { try { claim(); writeStored(dir, hash, stored); } catch (e) { log(`stored file ${hash} not written: ${e.message}`); } };
  // A file from its own folder, else from a spare one, which is then put back.
  function find(hash) {
    const live = readStored(dir, hash);
    if (live) return live;
    for (const from of spares()) {
      const f = readStored(from, hash);
      if (f) { if (!inTx()) tryWrite(hash, f.stored); return f; }
    }
    return null;
  }
  const form = (data, type) => {
    const packed = type.startsWith('text/') ? gzipSync(data) : null;
    return packed && packed.length < Buffer.byteLength(data) ? packed : data;
  };
  // The file of a blob, written ahead of its row. Inside a transaction it does nothing: the row keeps the bytes until tidy() moves them.
  function stage(data, type) {
    const hash = sha(data);
    if (disk && !inTx() && !readStored(dir, hash)) tryWrite(hash, Buffer.from(form(data, type)));
    return hash;
  }

  function put(data, type) {
    const hash = stage(data, type);
    if (has().get(hash)) return hash;
    const value = form(data, type), add = v => insert().run(hash, type, v, now());
    if (!disk || !dropping()) add(value);
    // The check and the insert share one write lock, so sweep() cannot take the file between them.
    else tx(() => add(dropping() && hash !== EMPTY && readStored(dir, hash) ? (typeof value === 'string' ? '' : Buffer.alloc(0)) : value));
    return hash;
  }

  function get(hash) {
    const b = select(hash);
    if (!b) return b;
    if (b.data.length || hash === EMPTY || !disk || !isHash(hash)) {
      if (b.type.startsWith('text/') && b.data[0] === 0x1f && b.data[1] === 0x8b) b.data = gunzipSync(b.data);
      return b;
    }
    const f = find(hash);
    if (!f) {
      lost(hash);
      throw httpError(500, `the stored file ${hash} is missing or damaged, and the database holds no other copy of it: copy it back from the files folder of a snapshot`);
    }
    b.data = typeof b.data === 'string' ? f.data.toString('utf8') : f.data;
    return b;
  }

  // One row: its file is written and read back; only then, when rows are dropped, is the row named in `ready`, to be emptied. A row
  // with no bytes gets its file back from a spare place.
  async function move(r, done, ready) {
    if (!r.size && r.hash !== EMPTY) {
      if (!existsSync(filePath(dir, r.hash)) && !find(r.hash)) { done.lost++; lost(r.hash); }
      return;
    }
    const drop = dropping() && r.hash !== EMPTY;
    if (!drop && existsSync(filePath(dir, r.hash))) return;
    const row = bytes().get(r.hash);
    if (!row) return;
    const stored = Buffer.from(row.data);
    if (!contentOf(r.hash, stored)) { done.bad++; return; } // the row is not what its hash names: it stays as it is
    claim();
    if (!await readStoredAsync(dir, r.hash)) {
      await writeStoredAsync(dir, r.hash, stored);
      if (!await readStoredAsync(dir, r.hash)) throw new Error('the file read back differs');
      done.written++;
    }
    if (drop) ready.push(r.hash);
  }

  // Empties the rows of one batch in one write. The snapshot folder takes its links here, a batch at a time, so the next snapshot
  // does not link every file at once; a folder's entry that another process made is made durable before the rows let go.
  async function release(ready, done) {
    if (!ready.length || closed) return;
    const spare = join(`${path}.snapshots`, 'files');
    for (const h of ready) linkInto(filePath(dir, h), filePath(spare, h));
    for (const folder of new Set(ready.map(h => dirname(filePath(dir, h))))) await syncPathAsync(folder);
    if (closed) return;
    tx(() => { if (dropping()) for (const h of ready) if (existsSync(filePath(dir, h))) done.emptied += Number(empty().run(h).changes); });
  }

  // The files of rows that are gone (the trigger blobs_gone names them), and temp files that a killed write left.
  function sweep() {
    const gone = db.prepare('SELECT hash FROM blob_gone LIMIT 200'), forget = db.prepare('DELETE FROM blob_gone WHERE hash=?');
    let removed = 0;
    for (let rows; (rows = gone.all()).length;) {
      tx(() => {
        for (const { hash } of rows) {
          if (isHash(hash) && !has().get(hash) && owns() && existsSync(filePath(dir, hash))) { rmSync(filePath(dir, hash), { force: true }); removed++; }
          forget.run(hash);
        }
      });
    }
    if (owns()) for (const d of readdirSync(dir).filter(n => /^[0-9a-f]{2}$/.test(n))) {
      for (const f of readdirSync(join(dir, d))) if (f.endsWith('.tmp')) try { if (Date.now() - statSync(join(dir, d, f)).mtimeMs > 3_600_000) rmSync(join(dir, d, f), { force: true }); } catch {}
    }
    return removed;
  }

  // The pass over every row, in small batches with a pause between them, so the engine keeps answering. It is safe to stop anywhere:
  // what is left to do is read from the rows and the folder, and the next pass does it.
  let closed = false, running = null;
  async function pass({ batch = 50, maxBytes = 8e6, pause = 20 } = {}) {
    const next = db.prepare('SELECT rowid AS n, hash, octet_length(data) AS size FROM blobs WHERE rowid > ? ORDER BY rowid LIMIT ?');
    const done = { written: 0, emptied: 0, lost: 0, bad: 0, failed: 0, removed: 0 };
    for (let after = 0; !closed;) {
      const rows = next.all(after, batch);
      if (!rows.length) { done.removed = sweep(); break; }
      let spent = 0;
      const ready = [];
      for (const r of rows) {
        after = r.n;
        if (isHash(r.hash)) try { await move(r, done, ready); } catch (e) { done.failed++; if (!closed) log(`stored file ${r.hash} not moved: ${e.message}`); }
        if (closed || (spent += r.size) >= maxBytes) break;
      }
      try { await release(ready, done); } catch (e) { done.failed += ready.length; if (!closed) log(`rows not emptied: ${e.message}`); }
      await new Promise(ok => setTimeout(ok, pause));
    }
    return done;
  }
  const tidy = options => {
    if (!disk) return Promise.resolve(null);
    return (running ??= pass(options).finally(() => { running = null; }));
  };

  const setMode = drop => db.prepare(`INSERT INTO meta (key,value) VALUES ('blob_rows',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(drop ? 'drop' : 'keep');
  // Puts the bytes back into every emptied row, for a rollback to a release that reads rows only.
  function keep() {
    setMode(false);
    const next = db.prepare('SELECT rowid AS n, hash FROM blobs WHERE rowid > ? AND octet_length(data)=0 AND hash<>? ORDER BY rowid LIMIT 100');
    const fill = db.prepare(`UPDATE blobs SET data=CASE typeof(data) WHEN 'text' THEN CAST(?1 AS TEXT) ELSE ?1 END WHERE hash=?2 AND octet_length(data)=0`);
    const done = { filled: 0, lost: 0 };
    for (let after = 0, rows; (rows = next.all(after, EMPTY)).length;) {
      after = rows.at(-1).n;
      const found = rows.filter(r => isHash(r.hash)).map(r => ({ hash: r.hash, f: find(r.hash) }));
      tx(() => { for (const { hash, f } of found) if (f) done.filled += Number(fill.run(f.stored, hash).changes); else done.lost++; });
      for (const { hash, f } of found) if (!f) lost(hash);
    }
    return done;
  }

  const status = () => ({
    ...db.prepare('SELECT count(*) AS rows, count(CASE WHEN octet_length(data)>0 THEN 1 END) AS inDatabase, coalesce(sum(octet_length(data)),0) AS bytesInDatabase FROM blobs').get(),
    emptied: dropping(), folder: dir,
  });

  // VACUUM gives the freed pages back to the disk. It holds the database for its whole run and writes its content twice (a temp
  // copy, then the log), so it runs only when asked (`files shrink`) and only with that room free.
  function shrink() {
    const n = p => Object.values(db.prepare(`PRAGMA ${p}`).get())[0];
    const need = 2 * (n('page_count') - n('freelist_count')) * n('page_size') + 64e6, before = n('page_count') * n('page_size');
    const free = (s => s.bavail * s.bsize)(statfsSync(dirname(path)));
    if (free < need) throw new Error(`shrinking needs ${Math.ceil(need / 1e6)} MB free on the disk of ${path}; ${Math.floor(free / 1e6)} MB are free`);
    db.exec('VACUUM');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return { before, after: n('page_count') * n('page_size') };
  }

  return { put, get, stage, tidy, keep, drop: () => setMode(true), status, shrink, close: () => { closed = true; } };
}

// ---- Snapshots ----

// A copy of the database is <time>-v<schema>.db, or .db.gz once packed; <time>-v<schema>.db.files names the stored files its emptied
// rows point to, and the folder's own `files` holds them. A file there is a hard link of the live one (a copy across disks), so
// nothing is copied twice, and it goes only when no copy kept in that folder names it.
const manifestOf = copy => `${copy.replace(/\.gz$/, '')}.files`;
const namesIn = file => { try { return readFileSync(file, 'utf8').split('\n').filter(isHash); } catch { return null; } };

// Does `to` need nothing from `from`? A link or a copy has the size and is no older. A file written anew since (or one cut short)
// replaces it only when it reads as what its name says, so a damaged file never takes the place of a good one.
function copied(from, to) {
  const a = statSync(from), b = statSync(to, { throwIfNoEntry: false });
  if (!b) return false;
  if (b.size === a.size && a.mtimeMs <= b.mtimeMs) return true;
  return !contentOf(basename(from), readFileSync(from));
}
function linkInto(from, to) {
  if (!existsSync(from) || copied(from, to)) return;
  makeDir(dirname(dirname(to))); makeDir(dirname(to));
  // A new name takes the link at once; a name that holds another file, and another disk, go through a temp file.
  try { linkSync(from, to); return; } catch {}
  const tmp = tmpOf(to);
  try {
    try { linkSync(from, tmp); } catch { copyFileSync(from, tmp); syncPath(tmp); }
    renameSync(tmp, to);
  } finally { rmSync(tmp, { force: true }); }
}

// Fills the snapshot folder for the copy at `copy`, before the copy takes its name, so a listed copy is whole.
export function cover(path, copy, name) {
  const into = join(dirname(copy), 'files');
  const db = new DatabaseSync(copy);
  let names;
  try {
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE name='blobs'`).get() || db.prepare(`SELECT 1 FROM meta WHERE key='files_from'`).get()) return;
    names = db.prepare('SELECT hash FROM blobs WHERE octet_length(data)=0 AND hash<>?').all(EMPTY).map(r => r.hash).filter(isHash);
  } finally { db.close(); }
  if (!names.length && !existsSync(into)) return;
  for (const h of names) linkInto(filePath(filesDir(path), h), filePath(into, h));
  const manifest = join(dirname(copy), `${name}.files`);
  writeFileSync(`${manifest}.part`, names.join('\n'), { mode: 0o600 });
  renameSync(`${manifest}.part`, manifest);
}

// The files of one copy that the second folder lacks, as [from, to] pairs; its list follows them.
export function* mirrorSteps(snapDir, dir, copy) {
  const list = manifestOf(basename(copy)), names = namesIn(join(snapDir, list));
  if (!names) return;
  for (const h of names) {
    const from = filePath(join(snapDir, 'files'), h), to = filePath(join(dir, 'files'), h);
    if (!existsSync(from) || copied(from, to)) continue;
    makeDir(dirname(dirname(to))); makeDir(dirname(to));
    yield [from, to];
  }
  makeDir(join(dir, 'files'));
  copyFileSync(join(snapDir, list), join(dir, list));
}
export function copyWhole(from, to) { copyFileSync(from, `${to}.part`); renameSync(`${to}.part`, to); }
export async function copyWholeAsync(from, to) { await copyFile(from, `${to}.part`); await rename(`${to}.part`, to); }

// After copies were dropped from a folder: the lists with no copy go, and the files that no kept copy names. A copy with no list
// that is as new as the listed ones may name any file, so then every file stays.
export function sweepCopies(dir, copies) {
  const into = join(dir, 'files');
  if (!existsSync(into)) return;
  const kept = new Set(copies.map(f => manifestOf(basename(f))));
  const lists = readdirSync(dir).filter(f => f.endsWith('.db.files'));
  for (const f of lists) if (!kept.has(f) && !existsSync(join(dir, f.replace(/\.files$/, '.part')))) rmSync(join(dir, f), { force: true });
  const stamp = f => Number(basename(f).split('-')[0]), listed = lists.filter(f => kept.has(f));
  if (!listed.length) return;
  const oldest = Math.min(...listed.map(stamp)), keep = new Set();
  for (const c of copies) {
    const names = namesIn(join(dir, manifestOf(basename(c))));
    if (names) for (const h of names) keep.add(h);
    else if (stamp(c) >= oldest) return;
  }
  for (const d of readdirSync(into).filter(n => /^[0-9a-f]{2}$/.test(n))) {
    for (const f of readdirSync(join(into, d))) if (isHash(f) && !keep.has(f)) rmSync(join(into, d, f), { force: true });
  }
}

// A restored database gets the stored files its emptied rows point to, from the folder the copy came from.
export function restoreFiles(file, to) {
  const db = new DatabaseSync(to);
  let names;
  try {
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE name='blobs'`).get()) return;
    names = db.prepare('SELECT hash FROM blobs WHERE octet_length(data)=0 AND hash<>?').all(EMPTY).map(r => r.hash).filter(isHash);
  } finally { db.close(); }
  for (const h of names) {
    if (readStored(filesDir(to), h)) continue;
    const f = readStored(join(dirname(file), 'files'), h);
    if (!f) throw new Error(`the copy points to the stored file ${h}, which ${join(dirname(file), 'files')} does not hold whole`);
    writeStored(filesDir(to), h, f.stored);
  }
}
