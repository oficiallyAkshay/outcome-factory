// The leak gate: refuse a commit whose files hold a word from the private list.
// The list lives outside the repository (OF_LEAK_WORDS, comma-separated, or ~/.outcome-factory/leak-words.txt),
// so the scan itself names nothing private. CI also refuses e-mail addresses and key-shaped strings.
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { KEY_SHAPES } from '../src/key-shapes.mjs';

const listFile = join(homedir(), '.outcome-factory/leak-words.txt');
const words = [
  ...(process.env.OF_LEAK_WORDS ?? '').split(','),
  ...(existsSync(listFile) ? readFileSync(listFile, 'utf8').split('\n') : []),
].map(w => w.trim().toLowerCase()).filter(Boolean);
const patterns = [/[\w.+-]+@[\w-]+\.[\w.]+/, ...KEY_SHAPES];
const allow = [/noreply@/];
// A pinned GitHub Action reference is a public address, not a private word.
const pinnedAction = /^\s*-?\s*uses:\s*[\w.-]+\/[\w.-]+@[0-9a-f]{40}\b/;

const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean);
const hits = [];
for (const f of files) {
  let text;
  try { text = readFileSync(f, 'utf8'); } catch { continue; }
  text.split('\n').forEach((line, i) => {
    const low = line.toLowerCase();
    if (!pinnedAction.test(line)) for (const w of words) if (low.includes(w)) hits.push(`${f}:${i + 1}: private word`);
    for (const p of patterns) if (p.test(line) && !allow.some(a => a.test(line))) hits.push(`${f}:${i + 1}: ${p.source.slice(0, 20)}`);
  });
}
if (hits.length) { console.error(hits.join('\n')); process.exit(1); }
console.log(`leak scan: ${files.length} files clean (${words.length} private words checked)`);
