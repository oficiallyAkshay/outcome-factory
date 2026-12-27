// The engine's real size, file by file, from the files git tracks. tests/doc-facts.test.mjs imports engineSize to check the README.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function engineSize(cwd = '.') {
  const files = execFileSync('git', ['ls-files', 'src', 'bin', 'adapters'], { cwd, encoding: 'utf8' })
    .split('\n').filter((f) => f.endsWith('.mjs'));
  const rows = files.map((f) => ({ file: f, lines: readFileSync(`${cwd}/${f}`, 'utf8').split('\n').length - 1 }));
  return { lines: rows.reduce((s, r) => s + r.lines, 0), files: rows.length, rows: rows.sort((a, b) => b.lines - a.lines) };
}
