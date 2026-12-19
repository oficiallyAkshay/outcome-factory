// Writes site/facts.json: the engine's real size, file by file, from the files git tracks.
// Run from the repository root: node site/facts.mjs. tests/doc-facts.test.mjs imports engineSize to check the README.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function engineSize(cwd = '.') {
  const files = execFileSync('git', ['ls-files', 'src', 'bin', 'adapters'], { cwd, encoding: 'utf8' })
    .split('\n').filter((f) => f.endsWith('.mjs'));
  const rows = files.map((f) => ({ file: f, lines: readFileSync(`${cwd}/${f}`, 'utf8').split('\n').length - 1 }));
  return { lines: rows.reduce((s, r) => s + r.lines, 0), files: rows.length, rows: rows.sort((a, b) => b.lines - a.lines) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { lines, files, rows } = engineSize();
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const facts = {
    date: new Date().toISOString().slice(0, 10),
    lines,
    files,
    dependencies: Object.keys(pkg.dependencies ?? {}).length,
    node: (pkg.engines?.node ?? '').replace('>=', ''),
    license: readFileSync('LICENSE', 'utf8').split('\n')[0].replace(' License', ''),
    rows,
  };
  writeFileSync('site/facts.json', JSON.stringify(facts, null, 1) + '\n');
  console.log(`${facts.lines} lines in ${facts.files} files`);
}
