// Writes site/facts.json: the engine's real size, file by file, from the files git tracks.
// Run from the repository root: node site/facts.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const files = execFileSync('git', ['ls-files', 'src', 'bin', 'adapters'], { encoding: 'utf8' })
  .split('\n').filter((f) => f.endsWith('.mjs'));
const rows = files.map((f) => ({ file: f, lines: readFileSync(f, 'utf8').split('\n').length - 1 }));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const facts = {
  date: new Date().toISOString().slice(0, 10),
  lines: rows.reduce((s, r) => s + r.lines, 0),
  files: rows.length,
  dependencies: Object.keys(pkg.dependencies ?? {}).length,
  node: (pkg.engines?.node ?? '').replace('>=', ''),
  license: readFileSync('LICENSE', 'utf8').split('\n')[0].replace(' License', ''),
  rows: rows.sort((a, b) => b.lines - a.lines),
};
writeFileSync('site/facts.json', JSON.stringify(facts, null, 1) + '\n');
console.log(`${facts.lines} lines in ${facts.files} files`);
