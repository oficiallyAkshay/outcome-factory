// The writing contract of a reply: a text file on this machine, named by the setting chat.writingContract. Its whole text goes to the
// reply agent. Its text is private: it is never logged, stored in a chat or put anywhere public. With none set, or when the file cannot
// be read, the short built-in one is used.
import { readFileSync } from 'node:fs';

export const BUILT_IN = 'Writing contract: answer first. Keep it short. Use plain words. Give no code, path or id that was not asked for.';

// { text, from: 'file' | 'built-in', fault? }. `fault` says why a set file was not used; it never holds the file's text.
export function writingContract(file) {
  if (!file) return { text: BUILT_IN, from: 'built-in' };
  try {
    const text = readFileSync(file, 'utf8');
    if (!text.trim()) return { text: BUILT_IN, from: 'built-in', fault: 'the file is empty' };
    return { text, from: 'file' };
  } catch (e) { return { text: BUILT_IN, from: 'built-in', fault: e?.code === 'ENOENT' ? 'the file is missing' : 'the file could not be read' }; }
}
