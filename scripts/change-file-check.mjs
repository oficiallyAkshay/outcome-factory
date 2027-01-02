// A pull request of a repository with .shipsheet/settings.json needs a change file: one that changes a file outside
// .shipsheet/not-shipped must add a file under .shipsheet/changes/, whatever its description says. The pinned Shipsheet
// check still reads the old description lines (Kind:, Title:, Note:, Picture:, No note:) in place of a file; this check closes that.
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { matchesGlob } from 'node:path';

const CHANGES = '.shipsheet/changes/';
export const globsOf = text => String(text ?? '').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));

// changed: [{ status, path }] of the pull request (status A, M, D, R...); notShipped: the globs of .shipsheet/not-shipped.
export function missingChangeFile(changed, notShipped) {
  const shipped = changed.filter(f => !f.path.startsWith(CHANGES) && !notShipped.some(g => matchesGlob(f.path, g)));
  if (!shipped.length) return null;
  const added = changed.some(f => f.status === 'A' && f.path.startsWith(CHANGES) && f.path.endsWith('.md'));
  return added ? null : shipped.map(f => f.path);
}

export function changedFiles(base, head, git = (...a) => execFileSync('git', a, { encoding: 'utf8' })) {
  return git('diff', '--name-status', '--no-renames', `${base}...${head}`).split('\n').filter(Boolean).map(l => { const [status, ...p] = l.split('\t'); return { status: status[0], path: p.join('\t') }; });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!existsSync('.shipsheet/settings.json')) process.exit(0);
  const [base, head] = [process.env.BASE_SHA, process.env.HEAD_SHA];
  if (!base || !head) { console.error('change-file-check: BASE_SHA and HEAD_SHA are needed'); process.exit(2); }
  const list = existsSync('.shipsheet/not-shipped') ? globsOf(readFileSync('.shipsheet/not-shipped', 'utf8')) : [];
  const missing = missingChangeFile(changedFiles(base, head), list);
  if (missing) { console.error(`This pull request changes ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` and ${missing.length - 5} more` : ''} and adds no change file under ${CHANGES}. The old description lines (Kind:, Title:, Note:) no longer stand in for one.`); process.exit(1); }
}
