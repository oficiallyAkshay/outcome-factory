#!/usr/bin/env node
// The cell's number must rise with every change to what its image is built from (the cell-image workflow publishes a number once).
// The gate check refuses a pull request that changes those files and leaves cell/VERSION as the base has it, and names the file to change.
// Usage (the gate check, a checkout with full history): BASE_SHA=<base> node scripts/cell-version.mjs
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const VERSION_FILE = 'cell/VERSION';
// The files the image is built from: what the workflow runs on.
// The files of the engine that cell/Dockerfile copies beside the cell folder.
export const ENGINE_FILES = ['src/start-check.mjs', 'src/credential-shapes.mjs', 'src/act-words.mjs'];
export const IMAGE_FILES = f => f.startsWith('cell/') || f === '.github/workflows/cell-image.yml' || ENGINE_FILES.includes(f);

// The refusal for a change to these files, or null. `base` and `head` are the text of cell/VERSION on each side (null: no file).
export function versionFault(files, base, head) {
  const changed = files.filter(f => f !== VERSION_FILE && IMAGE_FILES(f));
  if (!changed.length || base == null) return null;
  if (String(head ?? '').trim() !== String(base).trim()) return null;
  return `${changed[0]}${changed.length > 1 ? ` and ${changed.length - 1} more` : ''} changed but ${VERSION_FILE} is still ${String(base).trim()}: raise the number in ${VERSION_FILE}, as the cell-image workflow publishes a number once`;
}

// The tag the workflow publishes on main: the number, or, when another change took that number first, the number with the commit.
export function imageTag(cell, published, sha) {
  return published ? `${cell}-${String(sha).slice(0, 7)}` : cell;
}

const git = (...a) => { try { return execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'tag') { console.log(imageTag(process.env.CELL, process.env.PUBLISHED === '1', process.env.SHA)); }
  else {
    const base = process.env.BASE_SHA;
    const files = (git('diff', '--name-only', `${base}...HEAD`) ?? '').split('\n').filter(Boolean);
    const fault = versionFault(files, git('show', `${base}:${VERSION_FILE}`), git('show', `HEAD:${VERSION_FILE}`));
    if (fault) { console.error(`cell version: ${fault}`); process.exit(1); }
    console.log('cell version: ok');
  }
}
