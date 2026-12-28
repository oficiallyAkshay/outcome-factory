// The bytes of the blobs table, kept as files beside the database: `<db>.files/<first 2 of the hash>/<hash>`, folders 0700, files 0600.
// A file holds the stored form (a text may be gzipped); the hash is of the content. A file is written whole (a temp file, fsync,
// rename) before a row may point to it, and it is never changed in place, so a hard link of it stays what it was.
//
// The row's `data` column stays. By default it keeps its bytes too, so a release before this one, running beside this one during an
// update or after a rollback, reads every blob. With meta `blob_rows` = 'drop' (`files empty`) a row whose file was read back and
// matched is emptied, to an empty value of the type it had; `files keep` puts the bytes back. While rows are emptied the schema number
// in meta is raised by MARK, so a release that reads rows only refuses to open the database.
import { closeSync, copyFileSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { copyFile, open as openFile, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { sleep } from './time.mjs';

const sha = b => createHash('sha256').update(b).digest('hex');
const EMPTY = sha('');
export const isHash = h => /^[0-9a-f]{64}$/.test(h);
export const MARK = 1000;
export const filesDir = db => `${db}.files`; // named after the database, as its snapshot folder is: no two databases share one
export const filePath = (dir, hash) => join(dir, hash.slice(0, 2), hash);
const tmpOf = to => `${to}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;

// The content of a stored form, when it is the content the hash names; else null.
export function contentOf(hash, stored) {
  if (sha(stored) === hash) return stored;
  if (stored[0] !== 0x1f || stored[1] !== 0x8b) return null;
  try { const raw = gunzipSync(stored); return sha(raw) === hash ? raw : null; } catch { return null; }
}
// Can a row of this type be read as its content? Only a text type is gunzipped on a read.
const readable = (hash, type, data) => (type.startsWith('text/') ? !!contentOf(hash, data) : sha(data) === hash);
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
// written inside one. `lost` raises the alarm of a stored file that no place holds; `full` that of a disk with no room for the
// move, and with no text clears it. `copying` tells whether a snapshot is being made, by any process.
export function blobStore(db, { path, copyTo, now, select, tx, inTx, log, lost, full, copying = () => false }) {
  const disk = path !== ':memory:', dir = disk ? filesDir(path) : null;
  const q = sql => { let p; return () => (p ??= db.prepare(sql)); };
  const has = q('SELECT 1 FROM blobs WHERE hash=?'), insert = q('INSERT OR IGNORE INTO blobs (hash,type,data,at) VALUES (?,?,?,?)');
  const bytes = q('SELECT type, data FROM blobs WHERE hash=?'), mode = q(`SELECT value FROM meta WHERE key='blob_rows'`);
  const empty = q(`UPDATE blobs SET data=CASE typeof(data) WHEN 'text' THEN '' ELSE x'' END WHERE hash=?`);
  const dropping = () => mode().get()?.value === 'drop';
  // Where else a file may be: the snapshot folder beside the database, the second copy's folder (from meta too, so a job or a
  // command that was not told of it finds it), and, for the update check's copy, the live folder (src/update.mjs). A hard link
  // shares the file it links, so only the second copy survives a file damaged in place.
  const meta = q('SELECT value FROM meta WHERE key=?'), metaOf = k => meta().get(k)?.value;
  const setMeta = (k, v) => db.prepare('INSERT INTO meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
  const spares = () => { const second = copyTo || metaOf('copy_to'); return [join(`${path}.snapshots`, 'files'), second && join(second, 'files'), metaOf('files_from')].filter(Boolean); };
  // A write that fails (a full disk) loses nothing: the row then keeps its bytes.
  const tryWrite = (hash, stored) => { try { writeStored(dir, hash, stored); } catch (e) { log(`stored file ${hash} not written: ${e.message}`); } };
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
  // A row's bytes, also of a text row: CAST keeps what follows a NUL character.
  const raw = q('SELECT CAST(data AS BLOB) AS data FROM blobs WHERE hash=?');
  const sound = (hash, type) => readable(hash, type, Buffer.from(raw().get(hash).data));
  // A row takes its bytes from a file that was checked. A file's form is that of the type that wrote it first, so the row's value is
  // built from the content: a text row takes the text, a bytes row the form of its own type. Then it is read back.
  const fill = q(`UPDATE blobs SET data=CASE typeof(data) WHEN 'text' THEN CAST(?1 AS TEXT) ELSE ?2 END WHERE hash=?3`);
  function mend(hash, type, f) {
    const { changes } = fill().run(f.data, form(f.data, type), hash);
    if (changes && !sound(hash, type)) throw new Error(`the row ${hash} read back differs from its file`);
    return Number(changes);
  }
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
    // The check and the insert share one write lock, so sweep() cannot take the file between them. Another process may have renamed
    // the file there and not yet synced its folder, so the folder is synced before a row is made with no bytes.
    else tx(() => {
      const drop = dropping() && hash !== EMPTY && readStored(dir, hash);
      if (drop) syncPath(dirname(filePath(dir, hash)));
      add(drop ? (typeof value === 'string' ? '' : Buffer.alloc(0)) : value);
    });
    return hash;
  }

  function get(hash) {
    const b = select(hash);
    if (!b) return b;
    if (b.data.length || hash === EMPTY || !disk || !isHash(hash)) {
      // A row that is not what its hash names is served from a good file, and mended.
      if (disk && isHash(hash) && b.data.length && !readable(hash, b.type, Buffer.from(b.data))) {
        const f = find(hash);
        if (f) {
          if (!sound(hash, b.type)) try { tx(() => mend(hash, b.type, f)); } catch (e) { log(`row ${hash} not mended: ${e.message}`); }
          b.data = typeof b.data === 'string' ? f.data.toString('utf8') : f.data;
          return b;
        }
      }
      if (b.type.startsWith('text/') && b.data[0] === 0x1f && b.data[1] === 0x8b) b.data = gunzipSync(b.data);
      return b;
    }
    const f = find(hash);
    if (!f) {
      lost(hash);
      // The shape of httpError (src/http-error.mjs), made here: the kernel imports this file, so it imports no engine file.
      throw Object.assign(new Error(`the stored file ${hash} is missing or damaged, and the database holds no other copy of it: copy it back from the files folder of a snapshot`), { status: 500, code: 'internal', apiError: true });
    }
    b.data = typeof b.data === 'string' ? f.data.toString('utf8') : f.data;
    return b;
  }

  // One row: its file is written and read back; only then, when rows are dropped, is the row named in `ready`, to be emptied. A row
  // with no bytes gets its file back from a spare place. `look` names the rows of this pass's share, whose stored bytes are read.
  async function move(r, done, ready, look) {
    if (!r.size && r.hash !== EMPTY) {
      const there = look ? await readStoredAsync(dir, r.hash) : existsSync(filePath(dir, r.hash));
      if (!there && !find(r.hash)) { done.lost++; lost(r.hash); }
      return;
    }
    const drop = dropping() && r.hash !== EMPTY;
    if (!drop && !look && existsSync(filePath(dir, r.hash))) return;
    const row = bytes().get(r.hash);
    if (!row) return;
    let stored = Buffer.from(raw().get(r.hash).data);
    if (!readable(r.hash, row.type, stored)) { // the row is not what its hash names: mended from a good file, else it stays as it is
      const f = find(r.hash);
      if (!f) { done.bad++; return; }
      tx(() => mend(r.hash, row.type, f));
      stored = Buffer.from(raw().get(r.hash).data);
    }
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

  // The files of rows that are gone (the trigger blobs_gone names them), and temp files that a killed write left. A snapshot being made
  // may hold a row that went after it read the database, and has not linked its file yet: the files then wait for the next pass. The
  // rows are read before that question, so a snapshot that starts later never held them.
  function sweep() {
    const gone = db.prepare('SELECT hash FROM blob_gone LIMIT 200'), forget = db.prepare('DELETE FROM blob_gone WHERE hash=?');
    let removed = 0;
    for (let rows; (rows = gone.all()).length && !copying();) {
      tx(() => {
        for (const { hash } of rows) {
          if (isHash(hash) && !has().get(hash) && existsSync(filePath(dir, hash))) { rmSync(filePath(dir, hash), { force: true }); removed++; }
          forget.run(hash);
        }
      });
    }
    if (existsSync(dir)) for (const d of readdirSync(dir).filter(n => /^[0-9a-f]{2}$/.test(n))) {
      for (const f of readdirSync(join(dir, d))) if (f.endsWith('.tmp')) try { if (Date.now() - statSync(join(dir, d, f)).mtimeMs > 3_600_000) rmSync(join(dir, d, f), { force: true }); } catch {}
    }
    return removed;
  }

  // The pass over every row, in small batches with a pause between them, so the engine keeps answering. It is safe to stop anywhere:
  // what is left to do is read from the rows and the folder, and the next pass does it. Each pass also reads back a share of the
  // stored bytes, from where the last one stopped (meta `blob_checked`): a 24th of the rows and at least `check`, so an hourly
  // pass reads every one in a day. Before a batch writes, the disk must hold it and `reserve` bytes more.
  let closed = false, running = null;
  async function pass({ batch = 50, maxBytes = 8e6, pause = 20, check = 200, reserve = 0, free = () => (s => s.bavail * s.bsize)(statfsSync(dirname(path))) } = {}) {
    const next = db.prepare('SELECT rowid AS n, hash, octet_length(data) AS size FROM blobs WHERE rowid > ? ORDER BY rowid LIMIT ?');
    const done = { written: 0, emptied: 0, lost: 0, bad: 0, failed: 0, removed: 0, full: false };
    let quota = Math.max(check, Math.ceil(db.prepare('SELECT count(*) AS n FROM blobs').get().n / 24));
    let checked = Number(metaOf('blob_checked') ?? 0);
    const noRoom = why => { done.full = true; full?.(`no free disk for the stored files: ${why}`); };
    for (let after = 0; !closed && !done.full;) {
      const rows = next.all(after, batch);
      if (!rows.length) break;
      let need = 0, size = 0;
      for (const r of rows) {
        if (r.size && isHash(r.hash) && !existsSync(filePath(dir, r.hash))) need += r.size;
        if ((size += r.size) >= maxBytes) break;
      }
      if (need && free() < need + reserve) { noRoom(`the move needs ${Math.ceil((need + reserve) / 1e6)} MB`); break; }
      let spent = 0;
      const ready = [];
      for (const r of rows) {
        after = r.n;
        const look = quota > 0 && r.n > checked;
        if (look) { quota--; checked = r.n; }
        if (isHash(r.hash)) try { await move(r, done, ready, look); } catch (e) {
          done.failed++;
          if (!closed) log(`stored file ${r.hash} not moved: ${e.message}`);
          if (e.code === 'ENOSPC') { noRoom('the disk is full'); break; }
        }
        if (closed || (spent += r.size) >= maxBytes) break;
      }
      try { await release(ready, done); } catch (e) { done.failed += ready.length; if (!closed) log(`rows not emptied: ${e.message}`); }
      await sleep(pause);
    }
    if (closed) return done;
    // A share not used up means the pass reached the last row, so the next one starts at the first.
    try { setMeta('blob_checked', quota > 0 && !done.full ? 0 : checked); } catch (e) { log(`stored files: ${e.message}`); }
    if (!done.full) full?.(null);
    done.removed = sweep();
    return done;
  }
  const tidy = options => {
    if (!disk) return Promise.resolve(null);
    return (running ??= pass(options).finally(() => { running = null; }));
  };

  const setMode = drop => setMeta('blob_rows', drop ? 'drop' : 'keep');
  const mark = on => db.prepare(`UPDATE meta SET value=CAST(value AS INTEGER)${on ? '+' : '-'}? WHERE key='version' AND CAST(value AS INTEGER)${on ? '<' : '>='}?`).run(MARK, MARK);
  // Rows are emptied from now on. It refuses while a release that reads rows only still has the database open: a running job whose
  // process did not say it reads files (db.setJob), or a serving engine (`engine`, its pid) that did not say so at its open.
  function drop({ engine } = {}) {
    tx(() => {
      const job = db.prepare(`SELECT r.id FROM runs r LEFT JOIN meta m ON m.key='files_job:'||r.id WHERE r.state IN ('running','cancelling')
        AND r.claim_until >= ? AND r.job_pid IS NOT NULL AND m.value IS NOT CAST(r.job_pid AS TEXT) LIMIT 1`).get(now());
      if (job) throw new Error(`run ${job.id} has a job of an older release, which cannot read an emptied row: try again when it has ended`);
      if (engine != null && metaOf('files_engine') !== String(engine)) throw new Error('the serving engine is an older release, which cannot read an emptied row: update or stop it first');
      setMode(true); mark(true);
    });
  }
  // Puts the bytes back into every emptied row, for a rollback to a release that reads rows only. The mark that keeps such a release
  // out goes once no row is left empty.
  function keep() {
    setMode(false);
    const next = db.prepare('SELECT rowid AS n, hash, type FROM blobs WHERE rowid > ? AND octet_length(data)=0 AND hash<>? ORDER BY rowid LIMIT 100');
    const done = { filled: 0, lost: 0 };
    for (let after = 0, rows; (rows = next.all(after, EMPTY)).length;) {
      after = rows.at(-1).n;
      const found = rows.filter(r => isHash(r.hash)).map(r => ({ ...r, f: find(r.hash) }));
      tx(() => { for (const { hash, type, f } of found) if (f) done.filled += mend(hash, type, f); else done.lost++; });
      for (const { hash, f } of found) if (!f) lost(hash);
    }
    if (!done.lost) tx(() => { if (!dropping()) mark(false); });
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

  return { put, get, stage, tidy, keep, drop, status, alarmLost: lost, shrink, close: () => { closed = true; } };
}

// ---- Snapshots ----

// A copy of the database is <time>-v<schema>.db, or .db.gz once packed; <time>-v<schema>.db.files names the stored files its emptied
// rows point to, and the folder's own `files` holds them. A file there is a hard link of the live one (a copy across disks), so
// nothing is copied twice, and it goes only when no copy kept in that folder names it.
const manifestOf = copy => `${copy.replace(/\.(gz|held|bad)$/, '')}.files`;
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

// Fills the snapshot folder for the copy at `copy`, before the copy takes its name, so a listed copy is whole. A live file that is
// missing, or no longer the one linked, is read, and one that fails its hash is written again from a spare place; `lost` is told of
// a file that no place holds. A link damaged in place is left to the hourly pass, which reads every file within a day.
export function cover(path, copy, name, { copyTo = null, lost = () => {} } = {}) {
  const into = join(dirname(copy), 'files'), dir = filesDir(path);
  statSync(copy);
  const db = new DatabaseSync(copy, { readOnly: true }); // a copy that is gone fails here: an open that writes would make an empty file that then passes for a copy
  let names, second;
  try {
    const meta = k => db.prepare('SELECT value FROM meta WHERE key=?').get(k)?.value;
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE name='blobs'`).get() || meta('files_from')) return;
    names = db.prepare('SELECT hash FROM blobs WHERE octet_length(data)=0 AND hash<>?').all(EMPTY).map(r => r.hash).filter(isHash);
    second = copyTo || meta('copy_to');
  } finally { db.close(); }
  if (!names.length && !existsSync(into)) return;
  for (const h of names) {
    const a = statSync(filePath(dir, h), { throwIfNoEntry: false }), b = statSync(filePath(into, h), { throwIfNoEntry: false });
    if (a && b && a.size === b.size && a.mtimeMs <= b.mtimeMs) continue;
    if (!readStored(dir, h)) {
      const f = readStored(into, h) ?? (second ? readStored(join(second, 'files'), h) : null);
      if (!f) { lost(h); continue; }
      writeStored(dir, h, f.stored);
    }
    linkInto(filePath(dir, h), filePath(into, h));
  }
  const manifest = join(dirname(copy), `${name}.files`);
  writeFileSync(`${manifest}.part`, names.join('\n'), { mode: 0o600 });
  renameSync(`${manifest}.part`, manifest);
}

// The files of one copy that the second folder lacks, as [from, to] pairs; its list follows them. `seen` holds the hashes this pass
// already looked at for another copy. A null every few hundred files is a place for the caller to let its event loop run.
const LOOKS = 200;
export function* mirrorSteps(snapDir, dir, copy, seen = new Set()) {
  const list = manifestOf(basename(copy)), names = namesIn(join(snapDir, list));
  if (!names) return;
  for (const h of names) {
    if (seen.has(h)) continue;
    seen.add(h);
    if (seen.size % LOOKS === 0) yield null;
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
// that is as new as the listed ones may name any file, so then every file stays. Not called while a copy is being made (prune, src/db.mjs).
export function sweepCopies(dir, copies) {
  const into = join(dir, 'files');
  if (!existsSync(into)) return;
  const kept = new Set(copies.map(f => manifestOf(basename(f))));
  const lists = readdirSync(dir).filter(f => f.endsWith('.db.files'));
  for (const f of lists) if (!kept.has(f)) rmSync(join(dir, f), { force: true });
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
