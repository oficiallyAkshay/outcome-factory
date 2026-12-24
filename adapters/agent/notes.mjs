// The kept files of the newest saved entry of a ticket, for a step placed on another machine. No file outside the repository reaches
// that machine, and git must never carry them (a kept file is one the commit left out): the text notes of the run (.proof/, .report/)
// go in the prompt with their paths, the way ./pack.mjs sends rule files. Any other kept file, a file that is not text, a file that
// cannot be read, or notes past the budget keep the step on the engine machine, with the reason.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inRunFolder } from '../../src/documents.mjs';
import { PACK_MAX } from './pack.mjs';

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
    if (!buf) return { how: 'on this machine', reason: `the saved note ${f.path} cannot be read here, so it cannot go to the other machine` };
    if (!isText(buf)) return { how: 'on this machine', reason: `the saved file ${f.path} is not text, so it cannot go to the other machine` };
    size += buf.length;
    files.push({ name: f.path, text: buf.toString('utf8') });
  }
  if (size > room) return { how: 'on this machine', reason: `the saved notes are ${size} bytes, over the ${room} a job there takes` };
  return { how: 'in prompt', files, text: notesText(files) };
}

export const notesText = files => '\nThe notes of the run that stopped before this one are below, each under the path it had in its checkout. They are not in your checkout: ' +
  'write one at its path only if you need it, and never commit a file of .proof/ or .report/.\n' +
  files.map(f => `\n=== note ${f.name} ===\n${f.text.replace(/\n$/, '')}\n=== end of ${f.name} ===\n`).join('');
