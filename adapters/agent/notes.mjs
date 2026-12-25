// The kept files of the newest saved entry of a ticket, for a step placed on another machine. No file outside the repository reaches
// that machine, and git must never carry them (a kept file is one the commit left out): the text notes of the run (.proof/, .report/)
// go in the prompt with their paths, the way ./pack.mjs sends rule files. Any other kept file, a file that is not text, a file that
// cannot be read, or notes past the budget keep the step on the engine machine, with the reason.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { inRunFolder } from '../../src/documents.mjs';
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
// Returns { how: 'none' } | { how: 'in prompt', files, text } | { how: 'on this machine', reason }.
export function keptNotes({ saved, dir, room = PACK_MAX }) {
  const kept = (saved?.files ?? []).filter(f => f.where === 'kept');
  if (!kept.length) return { how: 'none' };
  const files = [];
  let size = 0;
  for (const f of kept) {
    if (!inRunFolder(f.path)) return { how: 'on this machine', reason: `the saved file ${f.path} is kept outside the commit and is no note, so it cannot go to the other machine` };
    const at = [saved.kept && join(saved.kept, f.path), dir && join(dir, f.path)].find(p => p && existsSync(p));
    let buf;
    try { buf = at ? readFileSync(at) : null; } catch { buf = null; }
    if (buf && heldByCommit(dir, [saved.head, 'HEAD'], f.path, buf)) continue; // the commit holds it: no note, no size
    if (!buf) return { how: 'on this machine', reason: `the saved note ${f.path} cannot be read here, so it cannot go to the other machine` };
    if (!isText(buf)) return { how: 'on this machine', reason: `the saved file ${f.path} is not text, so it cannot go to the other machine` };
    size += buf.length;
    files.push({ name: f.path, text: buf.toString('utf8') });
  }
  if (!files.length) return { how: 'none' };
  if (size <= room) return { how: 'in prompt', files, text: notesText(files) };
  // Over the room: the same files go whole, compressed (gzip, base64) with the one command that writes them back at their paths.
  const packed = packedText(files);
  if (Buffer.byteLength(packed) <= room) return { how: 'in prompt', files, text: packed, packed: true };
  return { how: 'on this machine', reason: `the saved notes are ${size} bytes (${Buffer.byteLength(packed)} compressed), over the ${room} a job there takes` };
}

// The one command a step runs on the packed block: it writes each note at its path, under the checkout's top folder.
export const UNPACK = `node -e 'const f=require("fs"),z=require("zlib"),p=require("path");for(const n of JSON.parse(z.gunzipSync(Buffer.from(f.readFileSync(process.argv[1],"utf8").replace(/\\s/g,""),"base64")))){f.mkdirSync(p.dirname(n.name),{recursive:true});f.writeFileSync(n.name,n.text)}'`;

export const packedText = files => {
  const b64 = gzipSync(JSON.stringify(files)).toString('base64').replace(/(.{100})/g, '$1\n');
  return '\nThe notes of the run that stopped before this one are packed below (all of them, whole): JSON of {name,text} entries, gzip, base64. ' +
    'They are not in your checkout. Save the block between the two marker lines to a file outside the checkout, such as /tmp/notes.b64, and run this once in the ' +
    `checkout's top folder to write each note at its path: ${UNPACK} /tmp/notes.b64\nNever commit a file of .proof/ or .report/.\n` +
    `\n=== packed notes ===\n${b64}\n=== end of packed notes ===\n`;
};

export const notesText = files => '\nThe notes of the run that stopped before this one are below, each under the path it had in its checkout. They are not in your checkout: ' +
  'write one at its path only if you need it, and never commit a file of .proof/ or .report/.\n' +
  files.map(f => `\n=== note ${f.name} ===\n${f.text.replace(/\n$/, '')}\n=== end of ${f.name} ===\n`).join('');
