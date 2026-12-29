// A stand-in for the scripted capture (cell/receiver/capture.mjs captureNode): one picture for each screen, in a folder named by
// the bytes of its page, so a changed page gives another picture, as the real one does.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const fakeCapture = async (node, { cwd }) => ({ ok: true, text: JSON.stringify({ screens: node.capture.screens.map(({ id }) => {
  let page = '';
  try { page = readFileSync(join(cwd, '.report/design', id, 'index.html'), 'utf8'); } catch { /* no page: one picture for all of them */ }
  const dir = `.report/design/shots/${id}-${createHash('sha256').update(page).digest('hex').slice(0, 12)}`;
  mkdirSync(join(cwd, dir), { recursive: true });
  writeFileSync(join(cwd, dir, 'full-390.png'), `picture of ${id} ${page}`);
  return { id, dir, pictures: [`${dir}/full-390.png`], faults: [] };
}) }) });

export const shotOf = (id, page = '') => `.report/design/shots/${id}-${createHash('sha256').update(page).digest('hex').slice(0, 12)}/full-390.png`;
