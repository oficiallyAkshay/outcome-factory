import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keepPage, pageFaults } from '../src/pages.mjs';

const db = { putBlob: () => 'b' };
const dir = html => { const d = mkdtempSync(join(tmpdir(), 'pg-')); writeFileSync(join(d, 'a.html'), html); return d; };

test('code that only looks like a link does not make a page missing files', () => {
  const html = '<html><body><script>var a=document.createElement("a");a.href=d.link;a.rel="x";\nx=\'<a href=\'+el(x)+\'>\'</script><!-- <img src=gone.png> --><template><img src="t.png"></template></body></html>';
  const r = keepPage(db, dir(html), { path: 'a.html' });
  assert.ok(r.page, JSON.stringify(r.faults));
});

test('a picture, a style and a script named by a tag and not there are reported with their lines', () => {
  const html = '<html>\n<link rel="stylesheet" href="s.css">\n<img src="p.png">\n<script src="j.js"></script>\n</html>';
  const { faults } = keepPage(db, dir(html), { path: 'a.html' });
  assert.deepEqual(faults.missing.sort(), ['j.js', 'p.png', 's.css']);
  const text = pageFaults(faults).join(' ');
  assert.match(text, /s\.css \(line 2 of a\.html\)/);
  assert.match(text, /p\.png \(line 3 of a\.html\)/);
  assert.match(text, /j\.js \(line 4 of a\.html\)/);
});
