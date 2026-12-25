// The kept files of the newest saved entry of a ticket, for a step placed on another machine. No file outside the repository reaches
// that machine, and git must never carry them (a kept file is one the commit left out): the text notes of the run (.proof/, .report/)
// go in the prompt with their paths, the way ./pack.mjs sends rule files. A kept file that is no note (a picture, a cache, an ignored
// file), one that is not text or cannot be read, and notes past the budget stay in the saved copy: the brief names each with its
// reason, and the next step makes it again or goes without. None of them ties the run to the engine machine.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inRunFolder } from '../../src/documents.mjs';
import { PACK_MAX } from './pack.mjs';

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
    if (!buf) { left.push({ name: f.path, why: 'it cannot be read' }); continue; }
    if (!isText(buf)) { left.push({ name: f.path, why: 'it is not text' }); continue; }
    if (size + buf.length > room) { left.push({ name: f.path, why: `it is ${buf.length} bytes and only ${Math.max(0, room - size)} are left in the job` }); continue; }
    size += buf.length;
    files.push({ name: f.path, text: buf.toString('utf8') });
  }
  return { how: 'in prompt', files, left, text: notesText(files, left) };
}

export const notesText = (files, left = []) => (files.length ? '\nThe notes of the run that stopped before this one are below, each under the path it had in its checkout. They are not in your checkout: ' +
  'write one at its path only if you need it, and never commit a file of .proof/ or .report/.\n' +
  files.map(f => `\n=== note ${f.name} ===\n${f.text.replace(/\n$/, '')}\n=== end of ${f.name} ===\n`).join('') : '') +
  (left.length ? `\nThe run that stopped before this one left these files in its saved copy on the engine machine. They are not in your checkout and are not sent. Make one again if you need it:\n${left.map(l => `- ${l.name} (${l.why})`).join('\n')}\n` : '');
