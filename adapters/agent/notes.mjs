// The kept files of the newest saved entry of a ticket, for a step placed on another machine. No file outside the repository reaches
// that machine, and git must never carry them (a kept file is one the commit left out): the text notes of the run (.proof/, .report/)
// go in the prompt with their paths, the way ./pack.mjs sends rule files. A kept file that is no note (a picture, a cache, an ignored
// file), one that is not text or cannot be read, and notes past the budget stay in the saved copy: the brief names each with its
// reason, and the next step makes it again or goes without. None of them ties the run to the engine machine.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { inRunFolder } from '../../src/documents.mjs';
import { fenced } from './fence.mjs';
import { PACK_MAX } from './pack.mjs';

// Does a commit of the checkout hold the file with exactly this content? Then the file is the repository's, not a note of the run.
export function heldByCommit(dir, refs, rel, buf) {
  if (!dir) return false;
  for (const ref of refs.filter(Boolean)) {
    try { return execFileSync('git', ['cat-file', 'blob', `${ref}:${rel}`], { cwd: dir, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).equals(buf); } catch { /* not in that commit */ }
  }
  return false;
}

const isText = buf => !buf.includes(0) && Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);

// saved: the entry ({ files, kept }). dir: the run's worktree (the copy there is read when the kept folder lacks it). room: the bytes left.
// Returns { how: 'none' } | { how: 'in prompt', files, left, text }; left holds { name, why } for each file that stays in the saved copy.
export function keptNotes({ saved, dir, room = PACK_MAX }) {
  const kept = (saved?.files ?? []).filter(f => f.where === 'kept');
  if (!kept.length) return { how: 'none' };
  const files = [], left = [];
  let size = 0;
  for (const f of kept) {
    if (!inRunFolder(f.path)) { left.push({ name: f.path, why: 'it is no note of the run' }); continue; }
    const at = [saved.kept && join(saved.kept, f.path), dir && join(dir, f.path)].find(p => p && existsSync(p));
    let buf;
    try { buf = at ? readFileSync(at) : null; } catch { buf = null; }
    if (buf && heldByCommit(dir, [saved.head, 'HEAD'], f.path, buf)) continue; // the commit holds it: no note, no size
    if (!buf) { left.push({ name: f.path, why: 'it cannot be read' }); continue; }
    if (!isText(buf)) { left.push({ name: f.path, why: 'it is not text' }); continue; }
    size += buf.length;
    files.push({ name: f.path, text: buf.toString('utf8') });
  }
  if (!files.length && !left.length) return { how: 'none' };
  if (size <= room) return { how: 'in prompt', files, left, text: notesText(files, left) };
  // Over the room: the same files go whole, compressed (gzip, base64) with the one command that writes them back at their paths.
  const packed = packedText(files, left);
  if (Buffer.byteLength(packed) <= room) return { how: 'in prompt', files, left, text: packed, packed: true };
  // Still over: the notes that fit go as they are, the rest stay in the saved copy with a line each.
  const fit = [], more = [...left];
  let used = 0;
  for (const f of files) {
    const n = Buffer.byteLength(f.text);
    if (used + n > room) more.push({ name: f.name, why: `it is ${n} bytes and only ${Math.max(0, room - used)} are left in the job` });
    else { used += n; fit.push(f); }
  }
  return { how: 'in prompt', files: fit, left: more, text: notesText(fit, more) };
}

// The one command a step runs on the packed block: it writes each note at its path, under the checkout's top folder.
export const UNPACK = `node -e 'const f=require("fs"),z=require("zlib"),p=require("path");for(const n of JSON.parse(z.gunzipSync(Buffer.from(f.readFileSync(process.argv[1],"utf8").replace(/\\s/g,""),"base64")))){f.mkdirSync(p.dirname(n.name),{recursive:true});f.writeFileSync(n.name,n.text)}'`;

const leftText = left => (left.length ? `\nThe run that stopped before this one left these files in its saved copy on the engine machine. They are not in your checkout and are not sent. Make one again if you need it:\n${left.map(l => `- ${l.name} (${l.why})`).join('\n')}\n` : '');

export const packedText = (files, left = []) => {
  const b64 = gzipSync(JSON.stringify(files)).toString('base64').replace(/(.{100})/g, '$1\n');
  return '\nThe notes of the run that stopped before this one are packed below (all of them, whole): JSON of {name,text} entries, gzip, base64. ' +
    'They are not in your checkout. Save the block between the two marker lines to a file outside the checkout, such as /tmp/notes.b64, and run this once in the ' +
    `checkout's top folder to write each note at its path: ${UNPACK} /tmp/notes.b64\nNever commit a file of .proof/ or .report/.\n` +
    `\n=== packed notes ===\n${b64}\n=== end of packed notes ===\n` + leftText(left);
};

export const notesText = (files, left = []) => (files.length ? '\nThe notes of the run that stopped before this one are below, each under the path it had in its checkout. They are not in your checkout: ' +
  'write one at its path only if you need it, and never commit a file of .proof/ or .report/.\n' +
  files.map(f => `\n=== note ${f.name} ===\n${fenced(f.text)}\n=== end of ${f.name} ===\n`).join('') : '') +
  leftText(left);
