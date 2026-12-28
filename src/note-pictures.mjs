// What's new pictures kept on disk (a folder beside the database), so a card never waits on a download and an engine
// restart or update forgets nothing. A feed read downloads each linked picture the engine does not hold (`keep`); the picture
// route answers from disk and downloads only one it does not hold yet (`get`). Each answer is recorded with its time and
// whether it came from disk (answers.jsonl in the folder), so a slow one can be found. The limits stay those of notePicture
// (src/update.mjs): the repository's own release files, only an svg, at most 512 KB.
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, appendFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const TAG = /^[\w.-]{1,64}$/, NAME = /^[\w.-]{1,200}\.svg$/;
export const validPicture = (tag, name) => TAG.test(tag) && !/^\.+$/.test(tag) && NAME.test(name);
const LOG_MAX = 256 * 1024;

// The (tag, name) a feed's picture link names, or null when it is no file of this repository's releases.
export function pictureOf(link, repo) {
  const m = repo && typeof link === 'string' ? link.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/) : null;
  if (!m || m[1].toLowerCase() !== repo.toLowerCase()) return null;
  let tag, name;
  try { tag = decodeURIComponent(m[2]); name = decodeURIComponent(m[3]); } catch { return null; }
  return validPicture(tag, name) ? { tag, name } : null;
}

// read(tag, name) downloads one picture as bytes (notePicture) and throws on a refusal. now() is the clock in ms.
export function createPictureStore({ dir, read, repo, now = () => Date.now() }) {
  const file = (tag, name) => join(dir, tag, name);
  const log = row => {
    try {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'answers.jsonl');
      if (existsSync(path) && statSync(path).size > LOG_MAX) {
        const lines = readFileSync(path, 'utf8').trim().split('\n');
        writeFileSync(path, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n');
      }
      appendFileSync(path, JSON.stringify(row) + '\n');
    } catch { /* a record that cannot be written never stops a picture */ }
  };
  const has = (tag, name) => existsSync(file(tag, name));
  const store = (tag, name, data) => {
    mkdirSync(join(dir, tag), { recursive: true });
    const tmp = `${file(tag, name)}.${process.pid}.tmp`;
    writeFileSync(tmp, data);
    renameSync(tmp, file(tag, name));
  };
  return {
    has,
    // The picture's bytes: from disk when held, else downloaded and kept. A refused download throws and keeps nothing.
    async get(tag, name) {
      const t0 = now();
      let fromDisk = false, data, status = 200;
      try {
        if (has(tag, name)) { data = readFileSync(file(tag, name)); fromDisk = true; }
        else { data = await read(tag, name); try { store(tag, name, data); } catch { /* served from the download; kept at the next try */ } }
        return data;
      } catch (e) { status = e.status ?? 502; throw e; }
      finally { log({ at: t0, tag, name, ms: now() - t0, fromDisk, status }); }
    },
    // A feed read: downloads each picture the feed links that the engine does not hold, and none it holds. A failed download
    // never throws: it is listed and tried again at the next feed read.
    async keep(feed) {
      const fetched = [], failed = [], seen = new Set();
      for (const e of feed?.entries ?? []) {
        const p = pictureOf(e.picture, repo);
        if (!p || seen.has(`${p.tag}/${p.name}`)) continue;
        seen.add(`${p.tag}/${p.name}`);
        if (has(p.tag, p.name)) continue;
        try { store(p.tag, p.name, await read(p.tag, p.name)); fetched.push(`${p.tag}/${p.name}`); }
        catch { failed.push(`${p.tag}/${p.name}`); }
      }
      return { fetched, failed };
    },
  };
}
