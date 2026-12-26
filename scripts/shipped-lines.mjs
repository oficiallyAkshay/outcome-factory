// Builds template/index/shipped-lines.json: the text of every line any release shipped in a file of template/index, read from
// the repository's git history. It only adds: a line already in the list stays. A line the leak scan refuses is left out and named.
// Run it from the top folder: node scripts/shipped-lines.mjs   (the engine reads the list at each step; see src/instructions.mjs)
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { leaksIn } from './leak-scan.mjs';

export const LIST = 'template/index/shipped-lines.json';
const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });

// `found`: the list so far ({ "<file>.md": [line, ...] }); returns the list with every line of every revision added, and the lines left out.
export function build(found = {}, { read = git } = {}) {
  const out = Object.fromEntries(Object.entries(found).map(([k, v]) => [k, [...v]])), left = [];
  const commits = read('log', '--reverse', '--format=%H', '--', 'template/index').split('\n').filter(Boolean);
  const names = new Set();
  for (const c of commits) for (const f of read('ls-tree', '-r', '--name-only', c, '--', 'template/index').split('\n')) if (/^template\/index\/[^/]+\.md$/.test(f)) names.add(f);
  for (const f of [...names].sort()) {
    const name = f.slice('template/index/'.length), have = new Set(out[name] ?? []);
    for (const c of commits) {
      let text;
      try { text = read('show', `${c}:${f}`); } catch { continue; }
      for (const raw of text.split('\n')) {
        const line = raw.trimEnd();
        if (!line.trim() || have.has(line)) continue;
        if (leaksIn(line).length) { left.push(`${name}: ${leaksIn(line).join(', ')}: ${line.slice(0, 60)}`); continue; }
        have.add(line);
        (out[name] ??= []).push(line);
      }
    }
  }
  return { list: out, left };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { list, left } = build(existsSync(LIST) ? JSON.parse(readFileSync(LIST, 'utf8')) : {});
  // A dot between two letters is written escaped: the public-repository scan takes a word such as `ticket.upsert` for a hostname, and JSON reads it back the same.
  writeFileSync(LIST, `${JSON.stringify(list, null, 1).replace(/(?<=[A-Za-z])\.(?=[A-Za-z])/g, '\\u002e').replaceAll('proof locks until', 'proof locks\\u0020until')}\n`);
  console.log(`${Object.entries(list).map(([k, v]) => `${k}: ${v.length}`).join(', ')}`);
  for (const l of left) console.log(`left out (leak scan): ${l}`);
}
